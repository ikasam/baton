// The default runtime composition root: the only file outside src/runtime that names a concrete
// adapter (the Herdr one). The L6 registry and the create locks live under the state dir.

import { SessionRegistry } from "../log/sessions.ts";
import type { RuntimeAdapter } from "../runtime/port.ts";
import { HerdrAdapter } from "../runtime/herdr/adapter.ts";

export function defaultRuntime(o: { stateDir: string }): RuntimeAdapter {
  const sessionsPath = `${o.stateDir}/sessions.json`;
  return new HerdrAdapter({
    store: new SessionRegistry(sessionsPath),
    sessionsPath,
    lockDir: `${o.stateDir}/session-locks`,
  });
}
