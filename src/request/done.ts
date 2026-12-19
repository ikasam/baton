// `baton done <id> --result <token>` for a RECEIVE action (spec §3.3): what each classification
// token does. Effects first, then the classification in L1; the caller closes the action last, so
// a crash in between is retried (creation is idempotent per action id).
//
//   new_request     create the request task (state Received) with criteria and due fixed
//   away | pause | day_end
//                   BEGIN the day machine (src/day/steps.ts; its E1 writes the lifecycle record);
//   return          BEGIN the return machine from `away` (src/day/start.ts: S2-S6, then running);
//                   in any other phase the legacy effect: release an `away` record outside the machine
//   resume          BEGIN the resume machine from `Paused` (S2-S6, S9, S10, then running); a pause that
//                   began on another day is resumed as a day start (S1...)
//   answer:<gate>   needs --answer <token>: the gate is closed with it (src/request/gate_flow.ts),
//                   then `gate_closed` and the reference (`receive_ref`) raise the RULE_REVIEW
//   comment:<task>  only the reference (`receive_ref`)
//   other           `receive_other`: the next `next` settles it by precedent or issues an ASK

import type { ActionLog, ActionRecord } from "../log/actions.ts";
import { type GateLock, type GatePort, receiveAnswer } from "./gate_flow.ts";
import { parseNewRequestFile, parseReceiveToken } from "./receive.ts";
import { releaseAway } from "./lifecycle_write.ts";
import { beginDay } from "../day/steps.ts";
import { beginResume, beginReturn } from "../day/start.ts";
import { readDay } from "../day/state.ts";
import type { SessionRegistry } from "../log/sessions.ts";
import type { RequestStore } from "./store.ts";

export interface ReceiveDoneDeps {
  log: ActionLog;
  stateDir: string;
  /** Opens the request store (needs a beads dir); only called for `new_request`. */
  requestStore(session: string): RequestStore;
  readFile(path: string): Promise<string>;
  /** Opens the gate store (needs a beads dir); only called for `answer:<gate>`. */
  gates?(session: string): GatePort;
  /** The one gate lock: held around the answer (src/request/gate_flow.ts). */
  lock?: GateLock;
  /** A fresh uuid for the record instance of a day end / away (default `crypto.randomUUID`). */
  newUuid?(): string;
  /** L6, for the orchestrator registration of a return (idempotent); absent = not registered. */
  registry?: SessionRegistry;
  claudeSessionId?: string;
  cwd?: string;
}

export type ReceiveDoneOutcome =
  | { ok: true; messages: string[]; warn?: string[] }
  | { ok: false; error: string };

export async function handleReceiveDone(
  deps: ReceiveDoneDeps,
  a: ActionRecord,
  result: string,
  file: string | undefined,
  inline: { criteria?: string; due?: string; answer?: string } = {},
): Promise<ReceiveDoneOutcome> {
  const token = parseReceiveToken(result);
  if (!token) return { ok: false, error: `not a RECEIVE result: ${result}` };
  const turn = a.refs?.[0] ?? a.task ?? "";
  if (token.kind !== "new_request" && file !== undefined) {
    return { ok: false, error: "--file is only for new_request" };
  }
  if (token.kind !== "answer" && inline.answer !== undefined) {
    return { ok: false, error: "--answer is only for answer:<gate>" };
  }
  const hasInline = inline.criteria !== undefined || inline.due !== undefined;
  if (token.kind !== "new_request" && hasInline) {
    return { ok: false, error: "--criteria/--due are only for new_request" };
  }
  const { log } = deps;
  // A RECEIVE that already answered a gate (its recorded `gate answer` intent) can only be
  // finished as that same answer: another classification of the same turn (`other`, `new_request`,
  // a comment, a lifecycle token) would leave a turn answered and unresolved, or create a request,
  // for a turn the gate already consumed. `answer:<gate>` itself is checked in receiveAnswer.
  if (token.kind !== "answer") {
    const intent = (await log.events()).find((e) =>
      e.type === "exec" && e.id === a.id && e.ok && e.command.startsWith("gate answer ")
    );
    if (intent && intent.type === "exec") {
      return {
        ok: false,
        error: `this RECEIVE already answered a gate (\`${intent.command}\`): finish it as ` +
          `that answer (answer:<gate> --answer <token>), not as ${result}; nothing was written`,
      };
    }
  }
  // Likewise a RECEIVE that already BEGAN a day end / away (its `lifecycle <kind>` exec) can only be
  // finished as that same token: the machine was started for this turn.
  // The begin is committed by the `day begin <kind> <record>` exec (written right after day.json)
  // as well as by the `lifecycle <kind>` exec (written after the begin returned): a crash between
  // the two leaves only the first.
  let beganKind: string | undefined;
  for (const e of await log.events()) {
    if (e.type !== "exec" || e.id !== a.id || !e.ok) continue;
    const m = /^lifecycle (away|pause|day_end|return|resume)$/.exec(e.command) ??
      /^day begin (away|pause|day_end|return|resume) \S+$/.exec(e.command);
    if (m) {
      beganKind = m[1];
      break;
    }
  }
  if (beganKind !== undefined && beganKind !== result) {
    return {
      ok: false,
      error: `this RECEIVE already began \`${beganKind}\`: finish it as ` +
        `${beganKind}, not as ${result}; nothing was written`,
    };
  }
  const messages: string[] = [];
  const warn: string[] = [];
  let request: string | undefined;

  switch (token.kind) {
    case "new_request": {
      if (hasInline && file !== undefined) {
        return { ok: false, error: "give --criteria and --due, or --file, not both" };
      }
      if (file === undefined && !(inline.criteria !== undefined && inline.due !== undefined)) {
        return { ok: false, error: "new_request needs --criteria <text> and --due <RFC 3339>" };
      }
      const parsed = file === undefined
        ? parseNewRequestFile(JSON.stringify({ criteria: inline.criteria, due: inline.due }))
        : parseNewRequestFile(await deps.readFile(file));
      if (!parsed.ok) return { ok: false, error: parsed.reason };
      const out = await deps.requestStore(a.session).receive({ ...parsed.value, action: a.id });
      if (!out.ok) return { ok: false, error: out.reason };
      request = out.view.id;
      await log.exec({
        id: a.id,
        session: a.session,
        command: `receive new_request ${request}`,
        ok: true,
      });
      messages.push(`request ${request} created (state ${out.view.state.st})`);
      break;
    }
    case "away":
    case "pause":
    case "day_end": {
      // BEGIN the machine (begin_away / begin_pause only from running, begin_day_end from running
      // or away); the
      // E1 step writes the record (src/day/steps.ts). A begin the machine refuses is recorded and
      // printed, and the RECEIVE is still closed: an open RECEIVE would outrank the day step.
      const who = { actionId: a.id, session: a.session };
      let begun: Awaited<ReturnType<typeof beginDay>>;
      try {
        begun = await beginDay(
          { stateDir: deps.stateDir, log, lock: deps.lock, newUuid: deps.newUuid },
          token.kind,
          who,
        );
      } catch (e) {
        begun = {
          ok: false,
          transient: true,
          refused: `the begin failed (${e instanceof Error ? e.message : String(e)}); retry`,
        };
      }
      // A transient failure (the gate lock, a write) is not a refusal of the machine: nothing is
      // recorded and the RECEIVE stays open, so the same done can be retried.
      if (!begun.ok && begun.transient) {
        return { ok: false, error: `${token.kind} was not begun: ${begun.refused}` };
      }
      if (begun.ok) {
        await log.exec({
          id: a.id,
          session: a.session,
          command: `lifecycle ${token.kind}`,
          ok: true,
          detail: begun.record,
        });
        messages.push(begun.message);
      } else {
        await log.exec({
          id: a.id,
          session: a.session,
          command: `lifecycle ${token.kind}`,
          ok: false,
          detail: begun.refused,
        });
        messages.push(`${token.kind} was refused: ${begun.refused}; nothing was started`);
      }
      break;
    }
    case "return": {
      // While the phase is `away`, `return` BEGINS the return machine (begin_return: S2 releases
      // the away record, S3-S6, then `running`). Any other phase keeps the legacy record effect
      // below (release an `away` record that sits outside the machine), except a shutdown at E1-E4
      // and a day start / return / rollover in progress, which refuse it.
      let day;
      try {
        day = await readDay(deps.stateDir);
      } catch (e) {
        return {
          ok: false,
          error: `the day state is unreadable (${e instanceof Error ? e.message : String(e)}); ` +
            "nothing was released",
        };
      }
      // A pause is ended by `resume`, never by `return`: releasing its `away` record outside the
      // machine would leave the machine paused with the trigger off and the workers stopped.
      if (
        day.phase === "Paused" ||
        (day.mode === "KPause" && day.ret && /^S(10|[1-9])$/.test(day.phase))
      ) {
        const why =
          "the day is paused (or being resumed): a pause ends with `resume`, not `return` " +
          "(for the user's turn to resume the day, report `baton done <the RECEIVE action id> " +
          "--result resume`)";
        await log.exec({
          id: a.id,
          session: a.session,
          command: "lifecycle return",
          ok: false,
          detail: why,
        });
        messages.push(`return was refused: ${why}; nothing was released`);
        break;
      }
      if (day.phase === "Away" || (day.ret && /^S(10|[1-9])$/.test(day.phase))) {
        let begun: Awaited<ReturnType<typeof beginReturn>>;
        try {
          begun = await beginReturn(
            {
              stateDir: deps.stateDir,
              log,
              lock: deps.lock,
              newUuid: deps.newUuid,
              registry: deps.registry,
              claudeSessionId: deps.claudeSessionId,
              cwd: deps.cwd,
            },
            { actionId: a.id, session: a.session },
          );
        } catch (e) {
          begun = {
            ok: false,
            transient: true,
            refused: `the begin failed (${e instanceof Error ? e.message : String(e)}); retry`,
          };
        }
        // a transient failure is not a refusal of the machine: nothing is recorded, the RECEIVE
        // stays open and the same done can be retried
        if (!begun.ok && begun.transient) {
          return { ok: false, error: `return was not begun: ${begun.refused}` };
        }
        await log.exec({
          id: a.id,
          session: a.session,
          command: "lifecycle return",
          ok: begun.ok,
          detail: begun.ok ? begun.record : begun.refused,
        });
        messages.push(
          begun.ok ? begun.message : `return was refused: ${begun.refused}; nothing was started`,
        );
        break;
      }
      if (
        /^E[1-4]$/.test(day.phase) || /^S(10|[1-9])$/.test(day.phase) ||
        day.phase === "RollingOver"
      ) {
        const why = /^E[1-4]$/.test(day.phase)
          ? `a shutdown is at ${day.phase}: return is refused until it is in the away ` +
            "phase (the E1-E4 steps run first)"
          : `the machine is at ${day.phase}: return is refused while a day start or rollover runs`;
        await log.exec({
          id: a.id,
          session: a.session,
          command: "lifecycle return",
          ok: false,
          detail: why,
        });
        messages.push(`return was refused: ${why}; nothing was released`);
        break;
      }
      const r = await releaseAway(deps.stateDir);
      await log.exec({
        id: a.id,
        session: a.session,
        command: "lifecycle return",
        ok: true,
        detail: typeof r === "string" ? r : `kept ${r.kept}`,
      });
      messages.push(
        r === "released"
          ? "away released"
          : r === "none"
          ? "no away record to release"
          : `the ${r.kept} stop stays in force (return releases only away)`,
      );
      break;
    }
    case "resume": {
      // The phase is `Paused`: BEGIN the resume (S2-S6, S9, S10, then running), or, when the pause
      // began on another day, the day start (S1...) (src/day/start.ts `beginResume`). The same
      // RECEIVE again is idempotent. In any other phase it is refused: nothing is released.
      let begun: Awaited<ReturnType<typeof beginResume>>;
      try {
        begun = await beginResume(
          {
            stateDir: deps.stateDir,
            log,
            lock: deps.lock,
            newUuid: deps.newUuid,
            registry: deps.registry,
            claudeSessionId: deps.claudeSessionId,
            cwd: deps.cwd,
          },
          { actionId: a.id, session: a.session },
        );
      } catch (e) {
        begun = {
          ok: false,
          transient: true,
          refused: `the begin failed (${e instanceof Error ? e.message : String(e)}); retry`,
        };
      }
      if (!begun.ok && begun.transient) {
        return { ok: false, error: `resume was not begun: ${begun.refused}` };
      }
      await log.exec({
        id: a.id,
        session: a.session,
        command: "lifecycle resume",
        ok: begun.ok,
        detail: begun.ok ? begun.record : begun.refused,
      });
      messages.push(
        begun.ok ? begun.message : `resume was refused: ${begun.refused}; nothing was started`,
      );
      break;
    }
    case "answer":
    case "comment": {
      if (token.kind === "answer") {
        // The user's answer closes the gate FIRST; only then is the reference written (it raises
        // the RULE_REVIEW, so a refused answer must leave none).
        if (!deps.gates) return { ok: false, error: "answer:<gate> needs a beads dir" };
        const out = await receiveAnswer(
          { log, gates: deps.gates(a.session), lock: deps.lock },
          a,
          token.gate,
          inline.answer,
        );
        if (!out.ok) return { ok: false, error: out.error };
        messages.push(...out.messages);
      }
      const refd = (await log.events()).some((e) => e.type === "receive_ref" && e.action === a.id);
      if (!refd) {
        await log.receiveRef({
          action: a.id,
          session: a.session,
          turn,
          ref_kind: token.kind,
          target: token.kind === "answer" ? token.gate : token.task,
        });
      }
      messages.push(`recorded the reference of the turn (${token.kind})`);
      break;
    }
    case "other": {
      // Once per action: a retry after a partial failure does not record the turn twice.
      const seenOther = (await log.events()).some(
        (e) => e.type === "receive_other" && e.action === a.id,
      );
      if (!seenOther) await log.receiveOther({ action: a.id, session: a.session, turn });
      messages.push(
        "the turn is recorded as `receive_other`: the next `baton next` settles it by precedent " +
          "or issues an ASK",
      );
      break;
    }
  }
  // The classification token itself, for every kind (R10b: a later correction is visible).
  const seen = (await log.events()).some((e) => e.type === "receive_class" && e.action === a.id);
  if (!seen) {
    await log.receiveClass({ action: a.id, session: a.session, turn, token: result, request });
  }
  return { ok: true, messages, warn };
}
