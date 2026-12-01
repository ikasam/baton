// Per-program flag allowlists. Design rule (spec §3.5, fail safe): a program on the read-only list
// is trusted only for the flags written down here. A flag outside its list is `unknown` (the
// segment is `unclassified`, never read_only and never silently ignored); a flag known to write a
// file (`-o FILE`, `--output`, `--fix`, `-C` of file...) is `write` (`state_changing`). Wrappers
// (`time`, `nice`, `env`...) use the same engine for their own options, see `peel` in shell.ts.

export interface FlagSpec {
  /** Short flags without a value (`-l`, clusters like `-la`). */
  s?: string;
  /** Short flags that take a value: the rest of the word or the next word. */
  v?: string;
  /** Short flags that write a file and take a value (`sort -o FILE`). */
  w?: string;
  /** Short flags that write without a value (`time -a`, `sed -i`). */
  wn?: string;
  /** Long flags without a value, space separated. A `=value` is accepted on any of them. */
  l?: string;
  /** Long flags that take a value (`--name=v` or `--name v`). */
  lv?: string;
  /** Long flags that write a file and take a value (`--output`). */
  lw?: string;
  /** Long flags that write without a value (`--fix`, `--append`). */
  lwn?: string;
  /** `-NUM` is accepted (`head -5`, `nice -5`, `seq -1 3`). */
  num?: boolean;
  /** The program has no flag syntax of its own: every word is an operand (`echo`, `test`). */
  any?: boolean;
  /** The program checks its own flags (`find`, `sed`, `awk`, `deno`, `curl`). */
  custom?: boolean;
  /** `+cmd` operands run commands (`less +!cmd`): only `+N` is accepted. */
  noPlus?: boolean;
}

export type FlagVerdict = "ok" | "write" | "unknown";

interface Parsed {
  s: string;
  v: string;
  w: string;
  wn: string;
  l: string[];
  lv: string[];
  lw: string[];
  lwn: string[];
}
const cache = new WeakMap<FlagSpec, Parsed>();
const words = (x?: string) => (x ?? "").split(/\s+/).filter((y) => y !== "");

function parsed(sp: FlagSpec): Parsed {
  let p = cache.get(sp);
  if (!p) {
    p = {
      s: sp.s ?? "",
      v: sp.v ?? "",
      w: sp.w ?? "",
      wn: sp.wn ?? "",
      l: words(sp.l),
      lv: words(sp.lv),
      lw: words(sp.lw),
      lwn: words(sp.lwn),
    };
    cache.set(sp, p);
  }
  return p;
}

/**
 * One option word at `at` (it starts with `-`, is longer than `-` and is not `--`). Returns the
 * verdict and the index of the next word (an option's separate value is consumed).
 */
export function flagStep(
  args: readonly string[],
  at: number,
  spec: FlagSpec,
): { verdict: FlagVerdict; next: number } {
  const w = args[at];
  const p = parsed(spec);
  if (w.startsWith("--")) {
    const body = w.slice(2);
    const eq = body.indexOf("=");
    const name = eq < 0 ? body : body.slice(0, eq);
    const hasVal = eq >= 0;
    if (name === "help" || name === "version") return { verdict: "ok", next: at + 1 };
    const all: [string, "l" | "lv" | "lw" | "lwn"][] = [
      ...p.l.map((n) => [n, "l"] as [string, "l"]),
      ...p.lv.map((n) => [n, "lv"] as [string, "lv"]),
      ...p.lw.map((n) => [n, "lw"] as [string, "lw"]),
      ...p.lwn.map((n) => [n, "lwn"] as [string, "lwn"]),
    ];
    let hits = all.filter(([n]) => n === name);
    // GNU accepts any unambiguous prefix: a prefix of a writing flag is that writing flag
    if (hits.length === 0 && name !== "") hits = all.filter(([n]) => n.startsWith(name));
    if (hits.length === 0) return { verdict: "unknown", next: at + 1 };
    const wr = hits.find(([, k]) => k === "lw" || k === "lwn");
    const first = wr ?? hits[0];
    const takes = first[1] === "lv" || first[1] === "lw";
    return {
      verdict: wr ? "write" : "ok",
      next: at + (takes && !hasVal ? 2 : 1),
    };
  }
  if (spec.num && /^-\d+$/.test(w)) return { verdict: "ok", next: at + 1 };
  let unknown = false;
  let next = at + 1;
  let ended = false;
  let wrote = false;
  for (let j = 1; j < w.length; j++) {
    const c = w[j];
    const rest = w.slice(j + 1);
    if (p.w.includes(c)) return { verdict: "write", next: at + (rest === "" ? 2 : 1) };
    if (p.wn.includes(c)) {
      wrote = true; // no value: the cluster goes on (`-ao FILE`)
      continue;
    }
    if (ended) continue; // after a value-taking flag only a writing flag still counts
    if (p.v.includes(c)) {
      next = at + (rest === "" ? 2 : 1);
      ended = true;
      continue;
    }
    if (p.s.includes(c)) continue;
    unknown = true;
  }
  return { verdict: wrote ? "write" : unknown ? "unknown" : "ok", next };
}

/** The worst verdict over the flags of `args` (after `--` everything is an operand). */
export function scanFlags(args: readonly string[], spec: FlagSpec): FlagVerdict {
  if (spec.any || spec.custom) return "ok";
  let out: FlagVerdict = "ok";
  for (let i = 0; i < args.length;) {
    const a = args[i];
    if (a === "--") break;
    if (spec.noPlus && a.startsWith("+") && !/^\+\d+$/.test(a)) {
      out = "unknown";
      i++;
      continue;
    }
    if (!a.startsWith("-") || a === "-") {
      i++;
      continue;
    }
    const st = flagStep(args, i, spec);
    if (st.verdict === "write") return "write";
    if (st.verdict === "unknown") out = "unknown";
    i = Math.max(st.next, i + 1);
  }
  return out;
}

/** Flag allowlists of the READ-ONLY program list (programs.ts). A program missing here is unclassified. */
export const FLAG_SPECS: Record<string, FlagSpec> = {
  ls: {
    s: "1aAbBcCdDfFgGhHiIklLmnNopqQrRsStTuUvxXZ@e%",
    v: "wI",
    l: "all almost-all author escape directory classify file-type full-time group-directories-first " +
      "no-group human-readable si dereference dereference-command-line inode kibibytes " +
      "hide-control-chars show-control-chars quote-name reverse recursive size numeric-uid-gid " +
      "literal ignore-backups context zero color",
    lv:
      "block-size format hide ignore indicator-style quoting-style sort tabsize time time-style width",
  },
  cat: {
    s: "AbeEnstTuv",
    l: "show-all number-nonblank show-ends number squeeze-blank show-tabs show-nonprinting",
  },
  head: {
    s: "qvz",
    v: "nc",
    num: true,
    l: "quiet silent verbose zero-terminated",
    lv: "lines bytes",
  },
  tail: {
    s: "qvzfFr",
    v: "ncsb",
    num: true,
    l: "follow quiet silent verbose zero-terminated retry",
    lv: "lines bytes pid sleep-interval max-unchanged-stats",
  },
  wc: {
    s: "lwcmLC",
    l: "bytes chars lines words max-line-length",
    lv: "files0-from",
  },
  grep: {
    s: "EFGPHhIiLlnoqrRsTUuVvwxzabcyZ",
    v: "eAfBCdDm",
    num: true,
    l: "extended-regexp fixed-strings basic-regexp perl-regexp ignore-case no-ignore-case " +
      "invert-match word-regexp line-regexp count color colour files-without-match " +
      "files-with-matches only-matching quiet silent no-messages byte-offset with-filename " +
      "no-filename line-number initial-tab unix-byte-offsets null text binary recursive " +
      "dereference-recursive null-data line-buffered no-group-separator",
    lv: "regexp file after-context before-context context label max-count binary-files devices " +
      "directories exclude exclude-from exclude-dir include group-separator",
  },
  sort: {
    s: "bdfghiMnRrsuVzcCm",
    v: "kStT",
    w: "o",
    lw: "output",
    l: "ignore-leading-blanks dictionary-order ignore-case general-numeric-sort human-numeric-sort " +
      "ignore-nonprinting month-sort numeric-sort random-sort reverse version-sort unique " +
      "zero-terminated stable check merge debug",
    lv:
      "key field-separator buffer-size temporary-directory sort random-source files0-from parallel batch-size",
  },
  uniq: {
    s: "cdDiuz",
    v: "fsw",
    l: "count repeated ignore-case unique zero-terminated",
    lv: "skip-fields skip-chars check-chars all-repeated group",
  },
  cut: {
    s: "sznw",
    v: "bcfd",
    l: "complement only-delimited zero-terminated",
    lv: "bytes characters fields delimiter output-delimiter",
  },
  tr: { s: "cCdsut", l: "complement delete squeeze-repeats truncate-set1" },
  jq: {
    s: "cCrjaSsneRMVh",
    v: "fL",
    l: "compact-output raw-output raw-output0 join-output ascii-output sort-keys slurp null-input " +
      "exit-status raw-input color-output monochrome-output tab stream stream-errors seq " +
      "unbuffered args jsonargs",
    lv: "indent from-file arg argjson slurpfile rawfile",
  },
  echo: { any: true },
  printf: { any: true },
  pwd: { s: "LP" },
  date: {
    s: "uRjn",
    v: "dfrvzI",
    wn: "",
    w: "s",
    lw: "set",
    l: "utc universal rfc-2822 debug resolution",
    lv: "date file reference iso-8601 rfc-3339",
  },
  true: { any: true },
  false: { any: true },
  test: { any: true },
  "[": { any: true },
  "[[": { any: true },
  ":": { any: true },
  stat: {
    s: "LfFlnqrsxZ",
    v: "ct",
    l: "dereference file-system terse",
    lv: "format printf",
  },
  file: {
    s: "bcdhiklLnprsvzNZ0",
    v: "fFmeP",
    wn: "C",
    lwn: "compile",
    l: "brief mime mime-type mime-encoding dereference no-dereference keep-going no-pad no-buffer " +
      "raw special-files uncompress uncompress-noreport print0 checking-printout apple extension",
    lv: "files-from separator magic-file exclude parameter",
  },
  which: {
    s: "as",
    l: "all read-alias skip-alias read-functions skip-functions skip-dot skip-tilde show-dot " +
      "show-tilde tty-only",
  },
  type: { s: "afpPt" },
  basename: { s: "azn", v: "s", l: "multiple zero", lv: "suffix" },
  dirname: { s: "z", l: "zero" },
  realpath: {
    s: "esmLPqzE",
    l: "canonicalize-existing canonicalize-missing no-symlinks logical physical quiet strip zero",
    lv: "relative-to relative-base",
  },
  readlink: {
    s: "fenmqsvzE",
    l: "canonicalize canonicalize-existing canonicalize-missing no-newline quiet silent verbose zero",
  },
  diff: {
    s: "abBcdeEfHiNnpqrstTuvwyZ",
    v: "UCFLISXxDW",
    l: "brief report-identical-files unified context ignore-case ignore-space-change " +
      "ignore-all-space ignore-blank-lines ignore-tab-expansion ignore-trailing-space new-file " +
      "unidirectional-new-file recursive text side-by-side show-c-function expand-tabs initial-tab " +
      "minimal speed-large-files strip-trailing-cr ed rcs normal no-dereference " +
      "suppress-common-lines left-column color no-ignore-file-name-case ignore-file-name-case",
    lv: "label from-file to-file exclude exclude-from ignore-matching-lines width tabsize " +
      "line-format old-line-format new-line-format unchanged-line-format starting-file ifdef " +
      "show-function-line horizon-lines changed-group-format palette",
  },
  cmp: {
    s: "blsxz",
    v: "in",
    l: "print-bytes verbose quiet silent",
    lv: "ignore-initial bytes",
  },
  comm: {
    s: "123iz",
    l: "check-order nocheck-order zero-terminated total",
    lv: "output-delimiter",
  },
  paste: { s: "sz", v: "d", l: "serial zero-terminated", lv: "delimiters" },
  join: {
    s: "iz",
    v: "aveFjot12",
    l: "ignore-case check-order nocheck-order zero-terminated header",
  },
  column: {
    s: "txnJmLx",
    v: "csoNHTROElWdp",
    l: "table fillrows json table-empty-lines keep-empty-lines",
    lv:
      "separator output-separator output-width table-columns table-name table-right table-truncate",
  },
  nl: {
    s: "p",
    v: "bdfhilnsvw",
    l: "no-renumber",
    lv: "body-numbering section-delimiter footer-numbering header-numbering line-increment " +
      "join-blank-lines number-format number-separator starting-line-number number-width",
  },
  tac: { s: "br", v: "s", l: "before regex", lv: "separator" },
  rev: {},
  fold: { s: "bs", v: "w", num: true, l: "bytes spaces", lv: "width" },
  expand: { s: "i", v: "t", num: true, l: "initial", lv: "tabs" },
  unexpand: { s: "af", v: "t", num: true, l: "all first-only", lv: "tabs" },
  od: {
    s: "abcdfhilosxvB",
    v: "AjNtw",
    l: "output-duplicates traditional",
    lv: "address-radix skip-bytes read-bytes format strings width endian",
  },
  xxd: { s: "abeEiprRuvC", v: "cglos", l: "" },
  hexdump: { s: "bcCdovx", v: "efns" },
  strings: {
    s: "afdwoxsvh",
    v: "netT",
    num: true,
    l: "all print-file-name include-all-whitespace data",
    lv: "bytes radix encoding target output-separator",
  },
  md5sum: {
    s: "bctwqz",
    l: "binary check tag text ignore-missing quiet status strict warn zero",
  },
  sha1sum: {
    s: "bctwqz",
    l: "binary check tag text ignore-missing quiet status strict warn zero",
  },
  sha256sum: {
    s: "bctwqz",
    l: "binary check tag text ignore-missing quiet status strict warn zero",
  },
  shasum: {
    s: "bctpqsUw0",
    v: "a",
    l: "binary check text portable tag ignore-missing quiet status strict warn zero",
    lv: "algorithm",
  },
  cksum: {
    s: "bclnqrstwz",
    v: "ao",
    l: "check binary text tag untagged raw base64 zero ignore-missing quiet status strict warn debug",
    lv: "algorithm length",
  },
  du: {
    s: "0aAbcDgHhklLmnPrSsxY",
    v: "BdItX",
    l: "all apparent-size bytes total dereference-args human-readable si inodes summarize " +
      "separate-dirs one-file-system count-links dereference no-dereference",
    lv: "block-size max-depth threshold time time-style exclude exclude-from files0-from",
  },
  df: {
    s: "abgHhiklmnPTv",
    v: "Btx",
    l: "all total human-readable si inodes local portability print-type no-sync",
    lv: "block-size type exclude-type output",
  },
  id: {
    s: "AGgnPpruZ",
    l: "context group groups name real user zero",
  },
  whoami: {},
  uname: {
    s: "amnoprsvIi",
    l: "all kernel-name nodename kernel-release kernel-version machine processor " +
      "hardware-platform operating-system",
  },
  hostname: {
    s: "fsdiIAayv",
    wn: "",
    w: "F",
    lw: "file",
    l: "fqdn short domain ip-address all-ip-addresses alias yp nis",
  },
  printenv: { s: "0", l: "null" },
  seq: { s: "w", v: "fst", num: true, l: "equal-width", lv: "format separator" },
  expr: { any: true },
  sleep: {},
  tree: {
    s: "aACdDfFghilnpqQrsStuUvxXJN",
    v: "LPIHT",
    w: "o",
    lw: "output",
    l: "dirsfirst noreport prune du inodes device gitignore fromfile matchdirs ignore-case nolinks",
    lv: "charset filelimit timefmt sort",
  },
  less: {
    s: "aBcCdeEfFgGiIJKmMnNqQrRsSuUVwWX~",
    v: "bhjkpPtTyzxD",
    w: "oO",
    lw: "log-file LOG-FILE",
    noPlus: true,
    l: "quit-at-eof QUIT-AT-EOF ignore-case IGNORE-CASE chop-long-lines RAW-CONTROL-CHARS " +
      "raw-control-chars line-numbers LINE-NUMBERS squeeze-blank-lines no-init quit-if-one-screen " +
      "no-lessopen",
    lv: "pattern prompt tabs tag shift jump-target",
  },
  more: { s: "cdfilprsuvn", num: true, noPlus: true, v: "n" },
  ps: {
    s: "aAcdeEfFHjlLmMNOPrTVwxyZn",
    v: "CGgopstUu",
    l: "no-headers no-heading headers forest",
    lv: "sort pid ppid user group tty format cols columns width lines rows cumulative",
  },
  pgrep: {
    s: "flvxinoacqVwI",
    v: "dgGPstuUFLTr",
    l: "full list-full list-name inverse exact count newest oldest ignore-case echo",
    lv:
      "delimiter pidfile lockfile parent pgroup session terminal euid uid group ns nslist runstates",
  },
  nproc: { l: "all", lv: "ignore" },
  uptime: { s: "phsV", l: "pretty since" },
  cd: { s: "LPe@" },
  pushd: { s: "n" },
  popd: { s: "n" },
  read: { s: "rseE", v: "adinNptu" },
  return: { num: true },
  exit: { num: true },
  shift: {},
  wait: { s: "nf", v: "p" },
  export: { s: "fnp" },
  unset: { s: "fvn" },
  local: { s: "aAfFgilnrtux" },
  declare: { s: "aAfFgilnprtux" },
  typeset: { s: "aAfFgilnprtux" },
  readonly: { s: "aAfp" },
  hash: { s: "lrt", v: "dp" },
  getopts: { any: true },
  let: { any: true },
  break: {},
  continue: {},
  find: { custom: true },
  sed: { custom: true },
  awk: { custom: true },
  gawk: { custom: true },
  mawk: { custom: true },
  deno: { custom: true },
  curl: { custom: true },
  rg: {
    s: "bcFhHiIlLnNopqsSuUvVwxPLaA.0", // not -z: --search-zip runs decompressor programs
    v: "ABCEdgjmMrtTefM",
    l: "hidden no-ignore ignore-case smart-case case-sensitive fixed-strings files " +
      "files-with-matches files-without-match count count-matches line-number no-line-number " +
      "column with-filename no-filename heading no-heading only-matching json vimgrep " +
      "word-regexp line-regexp invert-match multiline multiline-dotall follow no-messages quiet " +
      "stats type-list color null trim text binary sort-files pretty no-config no-ignore-vcs " +
      "no-ignore-parent no-ignore-dot no-ignore-global unrestricted one-file-system " +
      "max-columns-preview pcre2 auto-hybrid-regex crlf passthru debug trace no-require-git",
    lv: "regexp file glob iglob type type-not type-add max-count max-depth maxdepth max-filesize " +
      "replace context after-context before-context threads encoding colors sort sortr " +
      "path-separator ignore-file max-columns dfa-size-limit regex-size-limit context-separator " +
      "field-context-separator field-match-separator engine",
  },
};
FLAG_SPECS.egrep = FLAG_SPECS.grep;
FLAG_SPECS.fgrep = FLAG_SPECS.grep;

/** `deno SUBCOMMAND` flags. A subcommand not listed is classified elsewhere (denoVerdict). */
const DENO_BASE: FlagSpec = {
  s: "qh",
  v: "cL",
  l: "quiet no-config no-npm no-remote no-lock no-prompt",
};
export const DENO_SPECS: Record<string, FlagSpec> = {
  check: {
    ...DENO_BASE,
    l: DENO_BASE.l + " all remote doc doc-only frozen check",
    lv: "config import-map log-level node-modules-dir",
  },
  lint: {
    ...DENO_BASE,
    l: DENO_BASE.l + " rules json compact permit-no-files",
    lv: "config rules-tags rules-include rules-exclude ignore ext log-level",
    lwn: "fix",
  },
  info: {
    ...DENO_BASE,
    l: DENO_BASE.l + " json",
    lv: "location config import-map log-level node-modules-dir",
  },
  doc: {
    ...DENO_BASE,
    l: DENO_BASE.l + " json private lint",
    lv: "filter config import-map log-level name",
    lw: "output",
    lwn: "html",
  },
  fmt: {
    ...DENO_BASE,
    l: DENO_BASE.l + " check no-semicolons single-quote use-tabs permit-no-files",
    lv: "config ext ignore line-width indent-width prose-wrap log-level",
  },
};

const FIND_PRIMARIES = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-regextype",
  "-type",
  "-xtype",
  "-maxdepth",
  "-mindepth",
  "-depth",
  "-d",
  "-mtime",
  "-mmin",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-newer",
  "-anewer",
  "-cnewer",
  "-size",
  "-empty",
  "-perm",
  "-user",
  "-group",
  "-uid",
  "-gid",
  "-nouser",
  "-nogroup",
  "-prune",
  "-print",
  "-print0",
  "-printf",
  "-ls",
  "-true",
  "-false",
  "-not",
  "-and",
  "-or",
  "-a",
  "-o",
  "-xdev",
  "-mount",
  "-follow",
  "-L",
  "-H",
  "-P",
  "-readable",
  "-writable",
  "-executable",
  "-links",
  "-inum",
  "-lname",
  "-ilname",
  "-samefile",
  "-quit",
  "-noleaf",
  "-daystart",
  "-daywstart",
  "-warn",
  "-nowarn",
  "-used",
  "-fstype",
  "-context",
  "-help",
  "-version",
  "-ignore_readdir_race",
  "-noignore_readdir_race",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
]);
const FIND_WRITE = new Set(["-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** `find`: only the known read-only primaries; `-exec` payloads are classified on their own. */
export function findFlags(args: readonly string[]): FlagVerdict {
  let out: FlagVerdict = "ok";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (FIND_WRITE.has(a)) return "write";
    if (FIND_EXEC.has(a)) {
      i++;
      while (i < args.length && args[i] !== ";" && args[i] !== "+") i++;
      continue;
    }
    if (!a.startsWith("-") || a === "-") continue;
    if (FIND_PRIMARIES.has(a) || /^-newer[acBmt][acBmt]$/.test(a) || /^-O\d$/.test(a)) continue;
    if (/^-\d/.test(a) || /^-[ugoa]*[=+-][rwxXstugo]*$/.test(a)) continue; // a value: -5, -u=rw
    out = "unknown";
  }
  return out;
}
