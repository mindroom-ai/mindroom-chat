import fs from 'node:fs';
import { parseMxcUri } from './capture.mjs';

const set = (v) => new Set(v.trim().split(/\s+/));
const words = /[\p{L}\p{Nd}]+/gu;
const letters = ['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789'];
// @fontsource-variable/inter inter-latin-wght-normal.woff2, weight 400, 2048 units/em.
const advances = JSON.parse(fs.readFileSync(new URL('./interAdvanceWidths.json', import.meta.url)));
const width = (s) => [...s].reduce((sum, c) => sum + advances[c], 0);
const asciiClass = (c) => (c >= 'a' && c <= 'z' ? 0 : c >= 'A' && c <= 'Z' ? 1 : 2);
const pairs = letters.map((a) =>
  letters.map((b) =>
    [...a]
      .flatMap((x) => [...b].map((y) => [advances[x] + advances[y], x + y]))
      .sort((x, y) => x[0] - y[0])
  )
);
const scripts =
  `Latin Greek Cyrillic Armenian Hebrew Arabic Syriac Devanagari Bengali Gurmukhi Gujarati Oriya Tamil Telugu Kannada Malayalam Sinhala Thai Lao Tibetan Myanmar Georgian Hangul Ethiopic Cherokee Canadian_Aboriginal Khmer Mongolian Hiragana Katakana Han Bopomofo Yi Deseret`
    .split(' ')
    .map((s) => new RegExp(`\\p{Script=${s}}`, 'u'));
const unicodePools = new Map();
const shape = (c) => (c.length << 8) + Buffer.byteLength(c);
function unicodePool(c) {
  if (unicodePools.has(c)) return unicodePools.get(c);
  const n = c.codePointAt(0),
    script = scripts.find((re) => re.test(c));
  const kind = /\p{Nd}/u.test(c)
    ? /\p{Nd}/u
    : /\p{Lu}/u.test(c)
      ? /\p{Lu}/u
      : /\p{Ll}/u.test(c)
        ? /\p{Ll}/u
        : /[\p{Lo}\p{Lm}\p{Lt}]/u;
  const pool = [];
  for (let i = n & ~255; i < (n & ~255) + 256; i++) {
    const x = String.fromCodePoint(i);
    if (shape(x) === shape(c) && kind.test(x) && (!script || script.test(x))) pool.push(x);
  }
  unicodePools.set(c, pool);
  return pool;
}
const codeWords = set(
  `true false null None True False undefined NaN Infinity def class async await yield import from as pass return break continue for while if elif else in is not and or with try except finally raise assert lambda self super const let var function throw new typeof void delete export default switch case catch package public private protected static final extends implements interface type enum this print echo printf fi done then do end begin select SELECT FROM WHERE JOIN ON INSERT UPDATE DELETE INTO VALUES AND OR NULL AS WITH GROUP BY ORDER LIMIT int string bool float char number boolean graph flowchart sequenceDiagram stateDiagram stateDiagram-v2 classDiagram erDiagram gantt pie journey gitGraph mindmap timeline quadrantChart sankey-beta xychart-beta block-beta packet-beta requirementDiagram architecture-beta LR RL TB BT TD subgraph direction participant actor autonumber loop rect alt opt par critical note Note over left right of activate deactivate title section dateFormat axisFormat tickInterval excludes todayMarker classDef style linkStyle click fill stroke color stroke-width stroke-dasharray fill-opacity stroke-opacity positionBefore positionAfter link callback href`
);
// src/app/ui/toolNames.ts and MindRoom built-in tools.
const tools = set(
  `read_file read_file_chunk write_file save_file edit_file replace_file_chunk grep search_content search_files find_files ls list_files run_shell_command bash shell run_shell contacts_write edit_egress_service read_url read crawl scrape_webpage search_google search_news google_search web_search duckduckgo_search search_web search_memories list_memories get_memory add_memory update_memory delete_memory matrix_message schedule schedule_tool_call list_schedules edit_schedule cancel_schedule run_subagent continue_subagent spawn_subagent list_subagents send_subagent_message wait_for_subagent submit_task get_task cancel_task ask_question send_file read_skill load_skill list_skills use_skill execute_workflow run_workflow sleep think view_image generate_image generate_audio request_secret request_approval manage_todos todo job skill workflow_read workflow_write file_search requests web run_python agent_task fetch_url memory schedule_task list_jobs get_job cancel_job get_current_time room_info send_message download_file upload_file create_canvas read_canvas update_canvas list_agents create_trigger read_trigger update_trigger delete_trigger list_triggers attachment browser browser_control browser_read call_tool chat_ui code_mode compact_context complete_goal desktop_control desktop_read egress_credentials matrix_api_read matrix_api_write matrix_room matrix_voice_message pull_requests read_tool_output report_publishing run_desktop_shell scheduler search_knowledge_base serper skill_manage start_goal steer_subagent temporary_secrets thread_links thread_resolution thread_snooze thread_summary thread_tags thread_worktree tool_search triggers_read triggers_write view_file wait_goal website_read_url workflow`
);
// src/app/approvals/argumentFields.ts, LiveStepRow.tsx and the common MindRoom tool inputs.
const argumentKeys = set(
  `command args arguments path paths file file_path file_name filename query pattern regex url urls question prompt task action tool tool_name key keys value values text content message input output title description agent agent_name room room_id thread thread_id user user_id to cc bcc recipient recipients channel chat target contact_id party subject event event_id reply_id scope options limit offset page count recursive max_results max_bytes timeout timeout_ms cwd workdir working_directory name operation method body params headers format status result success error summary reason detail data type stdout stderr exit_code returncode truncated done start end start_line end_line line_number include exclude glob encoding mode language background enabled schedule cron timezone priority id agent_id job_id run_id workflow_id skill_name`
);
const triggerPayloadKeys = set('kind source_type'); // triggerWake.ts reads these two labels.
const languages = set(
  `abap actionscript ada apache applescript arduino asciidoc asm awk bash bat basic bicep c c++ clojure cmake coffee coffeescript cpp csharp cs css dart diff docker dockerfile elixir elm erb erlang fortran fsharp go golang gradle graphql groovy handlebars haskell hcl html http ini java javascript js json jsonc jsonl jsx julia kotlin kts latex less lisp lua make makefile markdown md mdx mermaid mips nginx nix objc objectivec ocaml pascal perl pgsql php plaintext pony powershell properties protobuf ps1 py python r rb regex rlang rs rst ruby rust sass scala scheme scss sh shell shellscript sql svelte swift tex text toml ts tsx typescript vbnet verilog vim vue wasm xml yaml yml zsh`
);
const publicHosts = set(
  `github.com www.github.com gist.github.com raw.githubusercontent.com matrix.to youtube.com www.youtube.com m.youtube.com youtu.be youtube-nocookie.com www.youtube-nocookie.com x.com www.x.com twitter.com www.twitter.com localhost 127.0.0.1 [::1] example.com example.org example.net en.wikipedia.org wikipedia.org`
);
const githubParts = set(
  `pull pulls issues issue commit commits tree blob actions runs jobs releases tag tags compare wiki discussion discussions raw src archive tarball zipball security projects checks files comments new edit settings`
);
const keepEmoji = set('🔧 ⏳ ⏰ 🎤'); // blocks.ts, toolPositions.ts, scheduled notices and voiceTranscripts.ts.
const wordEmoji =
  /(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?)*)/u;
const pathWords = new RegExp(`${wordEmoji.source}|[\\p{L}\\p{Nd}_-]+`, 'giu');
const pathTokens = new RegExp(`(?:%[a-f\\d]{2})+|${pathWords.source}`, 'giu');
const emojiChoices = [
  '☀☁☂☃☄☏☕☘☠☢☣☮☯♟♨⚓⚔⚕⚖⚗⚙⚛⚜⚡⚪⚫⛅⛄✈✉✊✋✌✍❤⭐',
  '😀😃😄😁😆😅😂🙂🙃😉😊😋😎🤩😍🥳🦊🐱🐻🐼🐨🦁🐸🐵🦄🐙🦋🍀🌵🌻🌼🍅🍉🍎🍐🍒🍓🚀🛸💎',
  '👨👩🧑👦👧👶👴👵',
].map((s) => [...s]);
const shortcodes =
  'smile grin wink joy blush heart rocket sparkles tada thumbsup eyes star fire wave bulb thinking sob 100 +1 -1'.split(
    ' '
  );

// Parsed bodies: thinkingPlaceholder.ts, threadEditBackfill.ts, transcribingPlaceholder.ts,
// restartMarker.ts, interactiveQuestion.ts, longText.ts, triggerWake.ts and pasteAttachmentMarker.ts.
// Markdown punctuation (including * and > < prefixes) is never rewritten.
const phrases =
  /\bThinking(?:\.{3}|…|⋯)|\b(?:Making progress|Almost there|Boosting the GPUs|Checking the thread|Composing the reply)\b|Router agent is transcribing…|\[Response interrupted(?: by service restart\]|: agent restarted to apply a config change\])?|React with an emoji or type the number to respond\.|\[(?:Message continues in attached file|Automated Task)\]|Reactive trigger context:|<\/?(?:untrusted_event_data|mx-reply)>|@room\b/u;
// agentCommandQuery.ts and composer commands.
const command =
  /(?<![\w/])(?:!(?:model|help|agents|agent|schedule|cancel|status|tools|clear|reset|stop|resume|version)|\/(?:goal|me|notice|shrug|topic|join|leave|invite|kick|ban|unban|nick|poll|help|clear|thread|compact))\b/u;
const webUrl = /^(https?:\/\/|ftp:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i;
const urlToken = /(?:\b(?:https?|mxc|ftp):\/\/|\bwww\.|\bmailto:)[^\s<>"`\\]+/iu;
const mxidToken =
  /(?<![\p{L}\p{Nd}_])(?:[@#!][\w.=/+-]+:(?:\[[0-9a-f:]+\]|[\w.-]+)(?::\d+)?|![\w.-]{16,}|\$[\w+=/-]+(?::[\w.-]+(?::\d+)?)?)/u;
const mxid =
  /^(?:[@#!][\w.=/+\u0080-\uFFFF-]+:(?:\[[0-9a-f:]+\]|[\w.-]+)(?::\d+)?|![\w.-]{16,}|\$[\w+/.=-]+(?::[\w.-]+(?::\d+)?)?)$/iu;
const opaqueSource =
  /(?:[\da-f]{8,}(?:-[\da-f]+)*|(?:toolu_|fc_|att_|tr_|call_|wf-|paste-|tool-job:)[\w.-]+|[\w-]{16,})/i;
const opaqueToken = new RegExp(`(?<![\\w-])${opaqueSource.source}(?![\\w-])`, 'i');
const opaque = new RegExp(`^${opaqueSource.source}$`, 'i');
const isOpaque = (v) =>
  opaque.test(v) &&
  (/^[\da-f-]+$/i.test(v) ||
    /^(?:toolu_|fc_|att_|tr_|call_|wf-|paste-|tool-job:)/.test(v) ||
    (/\d/.test(v) && /[a-z]/i.test(v)) ||
    (/[A-Z]/.test(v) && /[a-z]/.test(v)));
const repoToken = /(?<![\w/.-])[\w.-]+\/[\w.-]+#\d+\b/u;
const fileToken = /\bmindroom-paste-[\da-f]{6}\.txt\b/u;
const toolMarker = /🔧(?:[^\S\n]|&nbsp;)*`[\w.-]+`[^\S\n]*\[\d+\](?:[^\S\n]*⏳)?/u;
const term = /(?<![\w:]):[a-z0-9_+-]{1,40}:(?![\w:])/iu;
const markdownNumber = /^[ \t]*(?:>[ \t]*)*\d{1,9}(?=[.)][ \t])/mu;
const escape =
  /\\(?:frac|dfrac|tfrac|sqrt|sum|prod|int|lim|log|sin|cos|tan|alpha|beta|gamma|delta|epsilon|theta|lambda|mu|pi|sigma|phi|omega|begin|end|mathbf|mathbb|mathrm|text|left|right|cdot|times|infty|leq|geq|neq|pm|to|rightarrow|otimes|overline|underline|vec|bar|hat|dot|qquad|quad)\b|\\(?:u[\da-f]{4}|x[\da-f]{2}|[bfnrt"\\/])/iu;
const tokens = {
  task: /^[ \t]*(?:>[ \t]*)*(?:[-+*]|\d{1,9}[.)])[ \t]+\[[ xX]\](?=[ \t])/mu,
  marker: toolMarker,
  phrase: phrases,
  command,
  pasteMarker: /\[\[mindroom-paste:\{[^\r\n]*?\}\]\]/u,
  paste: fileToken,
  url: urlToken,
  mxid: mxidToken,
  repo: repoToken,
  opaque: opaqueToken,
  term,
  emoji: wordEmoji,
  number: markdownNumber,
  escape,
  word: words,
};
const token = new RegExp(
  Object.entries(tokens)
    .map(([key, re]) => `(?<${key}>${re.source})`)
    .join('|'),
  'gimu'
);
const tagToken =
  /<!--[^]*?(?:-->|$)|<![^>]*>|<\/?[a-z][^\s/<>]*(?:\s+(?:[^'"<>]|"[^"]*"|'[^']*')*)?\s*\/?>/gi;
const tags = set(
  `a b i u s strike del ins em strong sup sub span font mark p div blockquote h1 h2 h3 h4 h5 h6 br hr ol ul li table caption tbody tfoot thead tr th td dl dt dd pre code img summary details kbd samp var mx-reply untrusted_event_data input ruby rt rp math section think debug system plan analysis research style script textarea option noscript iframe`
);
const htmlAttributes = set(`
  alt title id name class style href src cite poster dir align target rel scope loading decoding role open
  start value rowspan colspan width height data-canonical-src data-md data-label data-mx-color
  data-mx-bg-color data-mx-maths data-mx-spoiler data-mx-emoticon aria-hidden aria-current
  data-mindroom-paste-marker data-mindroom-paste-id data-mindroom-paste-file data-mindroom-paste-chars
`);
const modelFamilies = set(`
  deepseek mistral qwen gemini claude gpt chatgpt codex grok llama mixtral codestral devstral magistral
  kimi minimax sonnet opus haiku r1 v3 o1 o3 o4 phi command
`);
const modelProviders = set(`
  openai anthropic google xai meta alibaba ollama openrouter azure bedrock vertex groq together cohere
`);
// Only complete public model IDs may expose version numbers, never release dates.
const day = '(?:0[1-9]|[12]\\d|3[01])';
const month = '(?:0[1-9]|1[0-2])';
const publicModel = [
  new RegExp(
    `^(?:gpt-(?:3\\.5-turbo|4(?:o(?:-mini)?|\\.1(?:-mini|-nano)?|-turbo)?|5(?:\\.[1-5])?(?:-mini|-nano|-pro)?)|o[134](?:-mini|-pro)?)(?:-(20\\d{2}-${month}-${day}))?$`
  ),
  new RegExp(
    `^claude-(?:3(?:-[57])?-(?:opus|sonnet|haiku)|(?:opus|sonnet|haiku)-4(?:-[0-9])?)(?:-(20\\d{2}${month}${day}))?$`
  ),
  new RegExp(
    `^gemini-(?:1\\.5|2\\.[05]|3(?:\\.1)?)-(?:pro|flash(?:-lite)?)(?:-preview(?:-(${month}-${day}))?)?$`
  ),
  /^(?:deepseek-(?:r1|v3|chat|reasoner)|grok-(?:[234](?:-mini|-fast)?|4\.1-fast))$/,
  /^qwen-?(?:2(?:\.5)?|3(?:\.[123])?)-(?:0\.5|1\.5|3|4|7|8|14|30|32|72|235)b(?:-instruct|-a3b|-a22b)?$/,
  /^llama-?(?:2|3(?:\.[123])?)-(?:1|3|7|8|11|13|70|90|405)b(?:-instruct|-chat)?$/,
];
const modelFamilyHead = new RegExp(
  `^(?:[^/:]+[/:])?(${[...modelFamilies].join('|')})(?![a-z])`,
  'i'
);
const escapePart = (v) => Buffer.from(v).toString('hex').toUpperCase().replace(/../g, '%$&');
function safeAttr(key, value) {
  if (
    /^(?:start|value|rowspan|colspan|width|height|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|opacity|offset|stroke-width|stroke-opacity|fill-opacity|data-mindroom-paste-chars)$/.test(
      key
    )
  )
    return /^[+-]?\d+(?:\.\d+)?(?:%|px)?$/.test(value);
  if (/^(?:data-mx-color|data-mx-bg-color|fill|stroke|color|stop-color)$/.test(key))
    return cssColor(value);
  if ((key === 'id' || key === 'href') && /^#?fn(?:ref)?\d+(?::\d+)?$/.test(value)) return true;
  if (key === 'viewbox') return /^[-+\d.\s,]+$/.test(value);
  if (key === 'xmlns') return /^(?:http:\/\/www.w3.org\/(?:2000\/svg|1999\/xhtml))$/.test(value);
  return /^(?:dir:ltr|dir:rtl|dir:auto|align:(?:left|center|right|middle|top|bottom)|loading:(?:lazy|eager)|decoding:(?:async|sync|auto)|target:_(?:blank|self|top|parent)|rel:(?:noopener|noreferrer|nofollow)(?: (?:noopener|noreferrer|nofollow))*|scope:(?:row|col|rowgroup|colgroup)|data-mx-emoticon:(?:true|)|data-mindroom-paste-marker:true|aria-hidden:(?:true|false)|aria-current:(?:true|false|page|step|location)|role:(?:img|presentation|button|heading|region)|stroke-linecap:(?:butt|round|square)|stroke-linejoin:(?:miter|round|bevel))$/.test(
    `${key}:${value}`
  );
}
const cssColor = (v) =>
  /^(?:#[a-f\d]{3,8}|(?:rgba?|hsla?)\([+.,% /\d-]+\)|transparent|currentColor|none|inherit|black|white|red|green|blue|orange|purple|yellow|gray|grey|pink|teal|cyan|magenta|navy|lime|silver|maroon)$/i.test(
    v.trim()
  );
const safeStyle = (v) =>
  v.split(';').every((entry) => {
    if (!entry.trim()) return true;
    const [key, value, extra] = entry.split(':').map((s) => s.trim());
    if (!value || extra !== undefined) return false;
    if (key === 'white-space' && value === 'pre-wrap') return true;
    if (/^(?:color|background-color)$/.test(key)) return cssColor(value);
    if (
      /^(?:font-size|line-height|letter-spacing|width|height|margin|padding|border-width)$/.test(
        key
      )
    )
      return /^(?:[-+]?\d+(?:\.\d+)?(?:px|em|rem|%)?\s*){1,4}$/.test(value);
    return /^(?:font-weight:(?:normal|bold|bolder|lighter|[1-9]00)|font-style:(?:normal|italic|oblique)|text-align:(?:start|end|left|right|center|justify)|text-decoration:(?:none|underline|line-through))$/.test(
      `${key}:${value}`
    );
  });
const entities = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  hellip: '…',
  mdash: '\u2014',
  ndash: '–',
  larr: '←',
  rarr: '→',
  zwj: '\u200d',
  zwnj: '\u200c',
};
const entityRe = /&(#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi;
function withEntities(text, scrub) {
  const positions = new Map();
  let removed = 0;
  const value = text.replace(entityRe, (entity, name, index) => {
    const n =
      name[0] === '#'
        ? name[1].toLowerCase() === 'x'
          ? parseInt(name.slice(2), 16)
          : Number(name.slice(1))
        : -1;
    const char = n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entities[name];
    if (!char) return entity;
    positions.set(index - removed, [entity, char]);
    removed += entity.length - char.length;
    return char;
  });
  const output = scrub(value);
  if (!positions.size) return output;
  if (output === value) return text;
  const encode = (v) =>
    v.replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  if (output.length !== value.length) return encode(output);
  return [...output.matchAll(/[^]/gu)]
    .map(({ 0: c, index }) => {
      const original = positions.get(index);
      if (!original) return c;
      const [entity, char] = original;
      if (c === char) return entity;
      if (/^&#x/i.test(entity))
        return `${entity.slice(0, 3)}${c
          .codePointAt(0)
          .toString(16)
          .padStart(entity.length - 4, '0')};`;
      if (entity.startsWith('&#'))
        return `&#${String(c.codePointAt(0)).padStart(entity.length - 3, '0')};`;
      return encode(c);
    })
    .join('');
}
const isJson = (text) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Register words before anonymizing any source strings. */
export function collectWords(value, vocabulary, hostSizes) {
  if (typeof value === 'string') {
    for (const [word] of value.matchAll(words))
      if (word.length >= 3) vocabulary.add(word.toLowerCase());
    if (hostSizes && /[\u0080-\u{10FFFF}]/u.test(value)) {
      for (const [url] of value.matchAll(new RegExp(urlToken, 'giu'))) {
        const written = /^www\./i.test(url) ? `https://${url}` : url;
        const host = webUrl.exec(written)?.[2].split('@').at(-1).replace(/:\d+$/, '');
        const canonical = host && /[\u0080-\u{10FFFF}]/u.test(host) && URL.parse(written)?.hostname;
        if (canonical) {
          const key = canonical.replace(/\.$/, '');
          hostSizes.set(key, Math.min(hostSizes.get(key) ?? Infinity, host.length));
        }
      }
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      collectWords(key, vocabulary, hostSizes);
      collectWords(child, vocabulary, hostSizes);
    }
  }
}

/** Share global identifiers, with a separate prose word table per logical message. */
export function createTextScrubber(random, vocabulary, viewerDomain, report, hostSizes) {
  const pick = (v) => v[Math.floor(random() * v.length)];
  // Insert label boundaries without adding characters; the shortest valid alias is v.invalid.
  const stemLength = Math.max(1, Math.min(253, viewerDomain?.length ?? 14) - '.invalid'.length);
  const stem = 'viewer'.padEnd(stemLength, 'x').slice(0, stemLength);
  const viewerAlias = `${stem.replace(/(.{62}).(?=.)/g, '$1.')}.invalid`;
  const eventIds = new Map();
  const aliases = new Map(),
    urls = new Map(),
    used = new Set(),
    hosts = new Map(),
    ports = new Map(),
    usedHosts = new Set();
  const count = (key) => {
    report.rules[key] = (report.rules[key] ?? 0) + 1;
  };
  function fit(input, context, maxAttempts = 32) {
    const table = context.words;
    count('words');
    if (table.has(input)) return table.get(input);
    const onlyDigits = /^\p{Nd}+$/u.test(input);
    const runs = [...input.matchAll(onlyDigits ? /\p{Nd}+/gu : /\p{Nd}{3,}/gu)];
    const source = input.toLowerCase();
    const ascii = /^[A-Za-z0-9]+$/.test(input);
    const chars = [...input];
    const classes = chars.map(asciiClass);
    const pools = chars.map((c, i) =>
      /^[A-Za-z0-9]$/.test(c) ? letters[classes[i]] : unicodePool(c)
    );
    const target = ascii ? width(input) : 0;
    let best,
      error = Infinity,
      unused = false;
    const consider = (word, gap) => {
      const folded = word.toLowerCase();
      if (
        gap > error ||
        folded === source ||
        codeWords.has(word) ||
        runs.some(({ 0: digits, index }) => word.slice(index, index + digits.length) === digits)
      )
        return;
      // A coincidental match elsewhere in the source only breaks width ties.
      const fresh = onlyDigits || !vocabulary.has(folded);
      if (gap === error && unused && !fresh) return;
      best = word;
      error = gap;
      unused = fresh;
    };
    if (/^[69]+$/.test(input))
      consider(
        input.replace(/./g, (d) => (d === '6' ? '9' : '6')),
        0
      );
    for (let i = 0; i < (ascii ? maxAttempts : 20) && !(error === 0 && unused); i++) {
      const trial = chars.map((c, j) => pick(pools[j]) ?? c);
      if (ascii && chars.length > 1) {
        const a = Math.floor(random() * chars.length);
        const b = (a + 1 + Math.floor(random() * (chars.length - 1))) % chars.length;
        const candidates = pairs[classes[a]][classes[b]];
        let remaining = target - width(trial.join('')) + advances[trial[a]] + advances[trial[b]];
        for (
          let j = 0;
          j < trial.length && (remaining < candidates[0][0] || remaining > candidates.at(-1)[0]);
          j++
        ) {
          if (j === a || j === b) continue;
          const old = advances[trial[j]],
            pool = letters[classes[j]];
          const change =
            remaining < candidates[0][0]
              ? remaining - candidates[0][0]
              : remaining - candidates.at(-1)[0];
          const adjust = [...pool].reduce(
            (x, y) =>
              Math.abs(advances[y] - old - change) < Math.abs(advances[x] - old - change) ? y : x,
            trial[j]
          );
          trial[j] = adjust;
          remaining += old - advances[adjust];
        }
        let lo = 0,
          hi = candidates.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (candidates[mid][0] < remaining) lo = mid + 1;
          else hi = mid;
        }
        for (let k = Math.max(0, lo - 7); k < Math.min(candidates.length, lo + 8); k++) {
          [trial[a], trial[b]] = candidates[k][1];
          const gap = Math.abs(candidates[k][0] - remaining);
          if (gap <= error) consider(trial.join(''), gap);
        }
      } else {
        const word = trial.join('');
        consider(word, ascii ? Math.abs(width(word) - target) : 0);
      }
      if (i >= 8 && error <= 1) break;
    }
    if (best === undefined) {
      count('wordShapeFallback');
      const trial = [...chars];
      for (const { index } of runs) {
        const i = ascii ? index : [...input.slice(0, index)].length;
        const alternatives = [...pools[i]].filter((c) => c !== chars[i]);
        trial[i] = ascii
          ? alternatives.reduce((best, c) =>
              Math.abs(advances[c] - advances[chars[i]]) <
              Math.abs(advances[best] - advances[chars[i]])
                ? c
                : best
            )
          : (alternatives[0] ?? chars[i]);
      }
      const word = trial.join('');
      consider(word, ascii ? Math.abs(width(word) - target) : 0);
      if (best === undefined) {
        for (const [i, c] of trial.entries()) {
          for (const replacement of pools[i]) {
            if (replacement === c) continue;
            trial[i] = replacement;
            consider(trial.join(''), ascii ? Math.abs(advances[replacement] - advances[c]) : 0);
          }
          trial[i] = c;
        }
      }
      if (best === undefined)
        throw new Error('No non-source substitute for a word in its Unicode class');
    }
    if (ascii && chars.length >= 3) {
      const bin =
        error < 12.8
          ? 'under0_1px'
          : error < 64
            ? 'under0_5px'
            : error < 128
              ? 'under1px'
              : 'atLeast1px';
      report.widths[bin] = (report.widths[bin] ?? 0) + 1;
    }
    table.set(input, best);
    return best;
  }
  function alias(value, prefix = '', alphabet) {
    if (!value || value === 'mindroom_router') return value;
    if (!aliases.has(value)) {
      let result;
      const suffix = value.slice(prefix.length);
      for (let i = 0; i < 64; i++) {
        result =
          prefix +
          (i < 2 && !alphabet && /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/.test(suffix)
            ? suffix.replace(/[A-Za-z0-9]+/g, (v) => fit(v, { words: new Map() }, 8))
            : [...suffix]
                .map((c) => {
                  if (/^[a-z0-9]$/i.test(c)) {
                    const pool =
                      alphabet === 'hex' && /[a-f]/i.test(c)
                        ? /[A-Z]/.test(c)
                          ? 'ABCDEF'
                          : 'abcdef'
                        : letters[asciiClass(c)];
                    return pick(pool);
                  }
                  return /[\p{L}\p{Nd}]/u.test(c) ? (pick(unicodePool(c)) ?? c) : c;
                })
                .join(''));
        if (result !== value && !used.has(result)) break;
      }
      aliases.set(value, result);
      used.add(result);
    }
    return aliases.get(value);
  }
  function opaqueId(value) {
    const prefix = /^(?:toolu_|fc_|att_|tr_|call_|wf-|paste-|tool-job:)/.exec(value)?.[0] ?? '';
    if (prefix === 'tool-job:') return prefix + opaqueId(value.slice(prefix.length));
    return alias(
      value,
      prefix,
      /^[\da-f-]+$/i.test(value.slice(prefix.length)) ? 'hex' : undefined
    );
  }
  const base83 =
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
  // The first digit is the component grid and sets the length. The rest is colour: 1 digit of
  // contrast, then a 24-bit average whose first base-83 digit is at most 28.
  const blurhash = (v) =>
    v.slice(0, 1) +
    Array.from(v.slice(1), (_, i) => base83[Math.floor(random() * (i === 1 ? 29 : 83))]).join('');
  const agent = (v) =>
    v === 'router' || v === 'mindroom_router'
      ? v
      : v.startsWith('mindroom_')
        ? `mindroom_${opaqueId(v.slice(9))}`
        : opaqueId(v);
  function webPort(port) {
    if (!port) return '';
    const raw = port.slice(1);
    const value = Number(raw);
    if (!ports.has(value)) {
      const digits = Math.min(String(value).length, 5);
      const min = digits === 1 ? 0 : 10 ** (digits - 1);
      const max = Math.min(10 ** digits - 1, 65535);
      let replacement;
      do replacement = min + Math.floor(random() * (max - min + 1));
      while (replacement === value || [21, 80, 443].includes(replacement));
      ports.set(value, replacement);
    }
    return `:${String(ports.get(value)).padStart(raw.length, '0')}`;
  }
  function webHost(v) {
    const [, hostname = v, explicitPort = ''] = /^(\[[^\]]+\]|[^:]+)(:\d+)?$/.exec(v) ?? [];
    const port = webPort(explicitPort);
    const plain = hostname.replace(/\.$/, '').toLowerCase();
    if (plain === viewerDomain?.toLowerCase().replace(/:\d+$/, '')) return viewerAlias + port;
    if (publicHosts.has(plain)) return hostname + port;
    if (hosts.has(plain)) return hosts.get(plain) + port;
    // Match the hostname class tested by rich-text/MessageLink.tsx. No generated name resolves
    // to a private service. Matrix server aliases are independent of browser destination names.
    const canIcon =
      plain !== viewerDomain &&
      plain.length <= 253 &&
      /\.[a-z][a-z\d-]*$/.test(plain) &&
      !/\.(?:localhost|local|internal|lan|home|arpa|test|invalid|example|onion)$/.test(plain) &&
      plain.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label));
    let result;
    if (/^(?:\d+\.){3}\d+$/.test(plain)) {
      const stem = `192.0.2.${1 + Math.floor(random() * 254)}`;
      result = stem;
      for (let i = 1; usedHosts.has(result) && i < 254; i++)
        result = `192.0.2.${((Number(stem.split('.').at(-1)) + i) % 254) + 1}`;
    } else if (plain.startsWith('[')) {
      do {
        result = `[2001:db8::${Math.floor(random() * 0xffffffff).toString(16)}]`;
      } while (usedHosts.has(result));
    } else {
      const prefix = plain.startsWith('www.') ? 'www.' : '';
      const displayed = hostSizes?.get(plain);
      const size = Math.min(displayed ?? Infinity, hostname.length) - prefix.length;
      const suffixes =
        canIcon && (displayed === undefined || size >= 13)
          ? ['.example.com', '.example.net', '.example.org']
          : ['.test'];
      const n = Math.max(1, size - suffixes[0].length);
      const name = hostname
        .slice(prefix.length)
        .slice(0, n)
        .toLowerCase()
        .replace(/[^a-z0-9.-]/g, 'x')
        .replace(/^[-.]|[-.]$/g, 'x');
      for (let i = 0; ; i++) {
        const label =
          i === 0
            ? opaqueId(name)
            : Array.from({ length: Math.min(240, n + Math.floor(i / 60)) }, () =>
                pick(letters[0])
              ).join('');
        result =
          prefix +
          label
            .split('.')
            .filter(Boolean)
            .flatMap((v) => v.match(/.{1,60}/g))
            .join('.') +
          suffixes[i % suffixes.length];
        if (!usedHosts.has(result) && result !== hostname) break;
      }
    }
    usedHosts.add(result);
    hosts.set(plain, result);
    return result + port;
  }
  function server(v) {
    if (v.toLowerCase() === viewerDomain?.toLowerCase()) return viewerAlias;
    if (publicHosts.has(v.toLowerCase())) return v;
    if (v.startsWith('[') || /^(?:\d+\.){3}\d+(?::\d+)?$/.test(v)) return alias(v, '', 'hex');
    const [host, port] = v.split(':');
    const name =
      host.length >= 5
        ? `${alias(host.slice(0, -5)).replace(/[-.]$/, 'x') || 'x'}.test`
        : `${alias(host)}.test`;
    return port === undefined ? name : `${name}:${opaqueId(port)}`;
  }
  function id(v) {
    if (v === '@room') return v;
    if (eventIds.has(v)) return eventIds.get(v);
    if (v.startsWith('mxc://')) {
      const parsed = parseMxcUri(v);
      if (!parsed) return v.slice(0, 6) + opaqueId(v.slice(6));
      return `mxc://${server(parsed.server)}/${opaqueId(parsed.mediaId)}${urlSuffix(v.slice(parsed.mxcUri.length))}`;
    }
    if (/^[@!$#]/.test(v)) {
      const a = v.indexOf(':');
      const local = a < 0 ? v.slice(1) : v.slice(1, a);
      return (
        v[0] +
        (v[0] === '@' && local.startsWith('mindroom_') ? agent(local) : opaqueId(local)) +
        (a < 0 ? '' : `:${server(v.slice(a + 1))}`)
      );
    }
    return opaqueId(v);
  }
  function orderEvents(ids, offset) {
    for (const [i, event] of [...ids].sort((a, b) => a.localeCompare(b)).entries()) {
      const colon = event.indexOf(':');
      const suffix = colon < 0 ? '' : `:${server(event.slice(colon + 1))}`;
      // The leading rank keeps the source sort order; random filler keeps the source length.
      let result = `$e${(offset + i).toString(36).padStart(12, '0')}`;
      const length = colon < 0 ? event.length : colon;
      while (result.length < length) result += pick(letters[Math.floor(random() * 3)]);
      eventIds.set(event, result + suffix);
    }
  }
  const repoPart = (v) => opaqueId(v.toLowerCase());
  function rewriteUrl(value) {
    const bare = /^www\./i.test(value);
    const written = bare ? `https://${value}` : value;
    const parsed = URL.parse(written);
    const original = webUrl.exec(written);
    if (!parsed || !original) return urlAlias(value);
    const [, scheme, authority, path, query, hash] = original;
    const canonical = urlAlias(parsed.href);
    const [, , aliasedAuthority, aliasedPath, aliasedQuery = '', aliasedHash = ''] =
      webUrl.exec(canonical);
    const port = /:(\d+)$/.exec(authority)?.[1];
    const host = !port
      ? aliasedAuthority
      : !parsed.port
        ? `${aliasedAuthority}:${port}`
        : aliasedAuthority.replace(/:(\d+)$/, (_, n) => `:${n.padStart(port.length, '0')}`);
    const spelling = (alias, source) =>
      /[\u0080-\u{10FFFF}]/u.test(source ?? '')
        ? alias.replace(/(?:%[89a-f][\da-f])+/gi, (part) => decode(part))
        : alias;
    const result =
      scheme +
      host +
      (path ? spelling(aliasedPath, path) : '') +
      spelling(aliasedQuery, query) +
      spelling(aliasedHash, hash);
    // Some spellings (for example backslashes in a web path) normalize more than we can project.
    const alias = URL.parse(result)?.href === URL.parse(canonical)?.href ? result : canonical;
    return bare ? alias.slice(8) : alias;
  }
  function urlAlias(value) {
    if (urls.has(value)) return urls.get(value);
    const match = webUrl.exec(value);
    let result;
    if (value.startsWith('mxc://')) result = id(value);
    else if (value.startsWith('mailto:'))
      result = `mailto:${id(`@${value.slice(7).replace('@', ':')}`)
        .slice(1)
        .replace(':', '@')}`;
    else if (match) {
      const [, scheme, authority, path, query = '', hash = ''] = match;
      const cut = authority.lastIndexOf('@');
      const host = authority.slice(cut + 1);
      const domain = host.toLowerCase().split(':')[0].replace(/\.$/, '');
      const github =
        /^(?:github\.com|www\.github\.com|gist\.github\.com|raw\.githubusercontent\.com)$/.test(
          domain
        );
      const youtube = /^(?:www\.|m\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)$/.test(domain);
      const matrix = domain === 'matrix.to';
      const user = cut < 0 ? '' : `${opaqueId(authority.slice(0, cut))}@`;
      const mlink = (fragment) =>
        fragment
          .split(/([/?&])/)
          .map((v) => {
            const decoded = decode(v);
            if (mxid.test(decoded)) return decoded === v ? id(v) : encodeURIComponent(id(decoded));
            if (v.startsWith('via=')) return `via=${server(v.slice(4))}`;
            return /^[/?&]$/.test(v) ? v : pathPart(v);
          })
          .join('');
      const pathname = path
        .split('/')
        .map((part, i) => {
          if (part === 'favicon.ico' || !part) return part;
          if (github && i <= 2) return repoPart(part);
          if (github && githubParts.has(part)) return part;
          if (youtube && /^(?:watch|shorts|embed|live|playlist)$/.test(part)) return part;
          if (/(?:twitter|x)\.com$/.test(domain) && /^(?:status|photo|video)$/.test(part))
            return part;
          return pathPart(part);
        })
        .join('/');
      const search = rewriteQuery(query, (key, val) => {
        if (youtube && key === 'v') return [key, pathPart(val)];
        if (youtube && /^(?:start|t)$/.test(key) && /^\d+(?:h|m|s)?(?:\d+[ms])*$/.test(val))
          return [key, val];
        if (matrix && key === 'via') return [key, server(val)];
        return [pathPart(key), pathPart(val)];
      });
      const anchor =
        github && /^#(?:L\d+(?:-L\d+)?|issuecomment-\d+|discussion_r\d+)$/.test(hash)
          ? hash.replace(/\d+/g, opaqueId)
          : matrix && hash
            ? `#${mlink(hash.slice(1))}`
            : pathPart(hash);
      result = `${scheme}${user}${webHost(host)}${matrix ? mlink(path) : pathname}${search}${anchor}`;
    } else result = pathPart(value);
    urls.set(value, result);
    return result;
  }
  function rewriteQuery(query, transform) {
    return query.replace(/([?&])([^=&]*)(=([^&]*))?/g, (_, sep, key, equal, value = '') => {
      const [name, val] = transform(key, value);
      return sep + name + (equal === undefined ? '' : `=${val}`);
    });
  }
  function urlSuffix(value) {
    const [, path, query = '', hash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(value) ?? [];
    return (
      pathPart(path ?? '') +
      rewriteQuery(query, (key, val) => [pathPart(key), pathPart(val)]) +
      pathPart(hash)
    );
  }
  function decode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  const urlContext = { emoji: new Map() };
  const pathWord = (v) => (wordEmoji.test(v) ? emoji(v, urlContext, false) : opaqueId(v));
  function pathPart(value) {
    // Preserve percent escapes and familiar file extensions, not their decoded content.
    const ext =
      /\.(?:png|jpe?g|gif|svg|ico|webp|mp4|webm|mp3|ogg|wav|m4a|pdf|txt|csv|jsonl?|md|py|ts|js|html|css|zip)$/i.exec(
        value
      )?.[0] ?? '';
    return (
      value.slice(0, value.length - ext.length).replace(pathTokens, (s) => {
        if (!s.startsWith('%')) return pathWord(s);
        const decoded = decode(s);
        if (decoded === s) return alias(s, '', 'hex');
        return escapePart(decoded.replace(pathWords, pathWord));
      }) + ext
    );
  }
  const pasteName = (v) =>
    v.replace(fileToken, (name) => `mindroom-${opaqueId(name.slice(9, -4))}.txt`);
  function model(value, context) {
    const lower = value.toLowerCase();
    const [provider, name, extra] = lower.split(/[/:]/);
    if (modelProviders.has(lower)) return value;
    if (extra === undefined) {
      const publicName = name && modelProviders.has(provider) ? name : lower;
      const match = publicModel.map((re) => re.exec(publicName)).find(Boolean);
      if (match) {
        const date = match[1];
        const swap = (v, max) =>
          String(1 + ((Number(v) + Math.floor(random() * (max - 1))) % max)).padStart(2, '0');
        return date
          ? value.slice(0, -date.length) +
              date.replace(
                /(20\d{2})?(-?)(\d{2})(-?)(\d{2})$/,
                (_, y, sep, m, dash, d) =>
                  (y ? `20${swap(y.slice(2), 99)}` : '') + sep + swap(m, 12) + dash + swap(d, 28)
              )
          : value;
      }
    }
    const family = modelFamilyHead.exec(value);
    const rewrite = (part) => part.replace(words, (word) => fit(word, context));
    if (!family) return rewrite(value);
    const at = family[0].length - family[1].length;
    return rewrite(value.slice(0, at)) + family[1] + rewrite(value.slice(family[0].length));
  }
  function tool(v) {
    return tools.has(v)
      ? v
      : v.startsWith('browser')
        ? `browser${opaqueId(v.slice(7))}`
        : opaqueId(v);
  }
  function emoji(v, context, preserveMarkers = true) {
    if (preserveMarkers && (keepEmoji.has(v) || !/\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(v)))
      return v;
    if (!context.emoji.has(v)) {
      const usedEmoji = new Set(context.emoji.values());
      let alias;
      for (let i = 0; i < 40; i++) {
        alias = v.replace(
          /\p{Regional_Indicator}|[0-9#*](?=\uFE0F?\u20E3)|\p{Extended_Pictographic}|\p{Emoji_Modifier}/gu,
          (c, offset) => {
            if (/\p{Regional_Indicator}/u.test(c))
              return String.fromCodePoint(0x1f1e6 + Math.floor(random() * 26));
            if (/\p{Emoji_Modifier}/u.test(c))
              return String.fromCodePoint(0x1f3fb + Math.floor(random() * 5));
            if (/[0-9#*]/.test(c)) return pick('0123456789');
            const pool =
              emojiChoices[
                c.length === 1
                  ? 0
                  : /\p{Emoji_Modifier}/u.test(v.slice(offset + 2, offset + 5))
                    ? 2
                    : 1
              ];
            return pick(pool.filter((candidate) => candidate !== c));
          }
        );
        if (alias !== v && !usedEmoji.has(alias)) break;
      }
      context.emoji.set(v, alias);
    }
    return context.emoji.get(v);
  }
  function plain(value, context, { code = false, args = false } = {}) {
    return value.replace(token, (match, ...args_) => {
      const [offset, input, groups] = args_.slice(-3);
      if (groups.task || groups.phrase || groups.command || groups.number) return match;
      if (groups.escape) {
        const hex = /^\\([ux])([\da-f]+)$/i.exec(match);
        if (!hex) return match;
        const source = String.fromCharCode(parseInt(hex[2], 16));
        const pool = letters[asciiClass(source)];
        const substitute = pick([...pool].filter((c) => c !== source));
        return `\\${hex[1]}${substitute.charCodeAt(0).toString(16).padStart(hex[2].length, '0')}`;
      }
      if (groups.marker) return match.replace(/`([^`]+)`/, (_, name) => `\`${tool(name)}\``);
      if (groups.pasteMarker) {
        const payload = match.slice(17, -2);
        if (!isJson(payload))
          return plain(match.replace('mindroom-paste:', 'mindroom-paste '), context);
        return match.replace(/"(?:[^"\\]|\\.)*"/g, (raw, at) => {
          const val = JSON.parse(raw);
          if (/^\s*:/.test(match.slice(at + raw.length)) && /^(?:v|id|chars|file)$/.test(val))
            return raw;
          return JSON.stringify(fileToken.test(val) ? pasteName(val) : opaqueId(val));
        });
      }
      if (groups.paste) return pasteName(match);
      if (groups.url) {
        let tail = /[.,;!?)\]}]+$/.exec(match)?.[0] ?? '';
        if (
          tail.startsWith(')') &&
          (match.match(/\(/g)?.length ?? 0) >= (match.match(/\)/g)?.length ?? 0)
        )
          tail = tail.slice(1);
        return rewriteUrl(match.slice(0, match.length - tail.length)) + tail;
      }
      if (groups.mxid) {
        if (match.startsWith('$') && input[offset + match.length] === '$')
          return `$${plain(match.slice(1), context, { code: true })}`;
        const trimmed = match.replace(/[.]+$/, '');
        return id(trimmed) + match.slice(trimmed.length);
      }
      if (groups.repo) {
        const [, owner, repo, number] = /^(.*?)\/(.*?)#(\d+)$/.exec(match);
        return `${repoPart(owner)}/${repoPart(repo)}#${opaqueId(number)}`;
      }
      if (groups.opaque && /\p{L}/u.test(match) && isOpaque(match)) return opaqueId(match);
      if (groups.term && shortcodes.includes(match.slice(1, -1))) {
        const options = shortcodes.filter(
          (s) => s.length + 2 === match.length && s !== match.slice(1, -1)
        );
        return options.length ? `:${options[0]}:` : match;
      }
      if (groups.emoji) return emoji(match, context);
      if (
        args &&
        argumentKeys.has(match) &&
        (offset === 0 || input.slice(offset - 2, offset) === ', ') &&
        input[offset + match.length] === '='
      )
        return match;
      if (code && codeWords.has(match)) return match;
      return match.replace(words, (v) => fit(v, context));
    });
  }
  function numberText(value, context) {
    return value.replace(/\d+/g, (run, at) => {
      const replacement = fit(run, context);
      return replacement.startsWith('0') && run.length > 1 && at === Number(value.startsWith('-'))
        ? `${run[0] === '1' ? '2' : '1'}${replacement.slice(1)}`
        : replacement;
    });
  }
  function number(value) {
    const printed = String(value);
    const digits = printed.match(/^(-?)(\d+)(?:\.(\d+))?(e[+-])?(\d+)?$/);
    if (!digits) throw new Error('Cannot scrub an unrepresentable argument number');
    const [, sign, whole, fraction, exponent, power] = digits;
    const zeros = whole === '0' ? (fraction?.match(/^0+/)?.[0] ?? '') : '';
    const fresh = (source, first = false, last = false) =>
      source.replace(/\d/g, (digit, i) => {
        const nonzero = (first && i === 0) || (last && i === source.length - 1);
        return pick(letters[2].slice(Number(nonzero)).replace(digit, ''));
      });
    const powers =
      exponent &&
      Array.from({ length: exponent === 'e-' ? 324 : 308 }, (_, i) => String(i + 1)).filter(
        (p) => p.length === power.length && [...p].every((d, i) => d !== power[i])
      );
    // IEEE-754 rounding can change the generated digits or shorten the printed mantissa.
    for (let i = 0; i < 256; i++) {
      const mantissa =
        (whole === '0' && fraction ? '0' : fresh(whole, whole !== '0')) +
        (fraction ? `.${zeros + fresh(fraction.slice(zeros.length), Boolean(zeros), true)}` : '');
      const proposal = sign + mantissa + (exponent ? exponent + pick(powers) : '');
      const candidate = Number(proposal);
      if (String(candidate) === proposal) return candidate;
    }
    if ((whole + (fraction ?? '')).replace(/^0+|0+$/g, '').length <= 2) return value;
    throw new Error('No same-shape substitute for an argument number');
  }
  function json(value, context, keepTopKeys, fieldAliases) {
    if (!isJson(value)) return undefined;
    let depth = 0,
      topKey;
    return value.replace(
      /"(?:[^"\\]|\\[^])*"|[[\]{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
      (match, offset) => {
        if (/^-?\d/.test(match)) return numberText(match, context);
        if (match.length === 1) {
          depth += '{['.includes(match) ? 1 : -1;
          return match;
        }
        const key = /^\s*:/.test(value.slice(offset + match.length));
        const decoded = JSON.parse(match);
        if (key && depth === 1) {
          topKey = decoded;
          if (keepTopKeys?.has(decoded.toLowerCase()) || fieldAliases?.has(decoded)) return match;
        }
        const output =
          (!key && depth === 1 ? fieldAliases?.get(topKey) : undefined) ?? plain(decoded, context);
        if (output === decoded) return match;
        if (output.length !== decoded.length) return JSON.stringify(output);
        let index = 0;
        const raw = match.slice(1, -1).replace(/\\u[\da-f]{4}|\\[^]|[^]/gi, (ch) => {
          const replacement = output[index++];
          if (/^\\u/i.test(ch))
            return `\\u${replacement.charCodeAt(0).toString(16).padStart(4, '0')}`;
          if (ch.startsWith('\\')) return ch;
          return replacement;
        });
        return `"${raw}"`;
      }
    );
  }
  function text(value, context, options = {}) {
    if (!value || !/\S/.test(value)) return value;
    if ('{['.includes(value.trimStart()[0])) {
      const bom = value.startsWith('\uFEFF') ? '\uFEFF' : '';
      const transformed = json(
        value.slice(bom.length),
        context,
        options.args ? argumentKeys : undefined,
        options.fieldAliases
      );
      if (transformed !== undefined) return bom + transformed;
    }
    if (options.args) {
      const parts = [...value.matchAll(/(?:^|, )([A-Za-z_][\w.-]*)=/g)];
      if (parts[0]?.index === 0)
        return parts
          .map((part, i) => {
            const param = value.slice(part.index + part[0].length, parts[i + 1]?.index);
            const label = argumentKeys.has(part[1].toLowerCase())
              ? part[0]
              : part[0].replace(part[1], (key) => plain(key, context));
            return label + (json(param, context, argumentKeys) ?? plain(param, context));
          })
          .join('');
    }
    let fence,
      language,
      untrusted = false,
      payload = '';
    const result = [];
    const flush = () => {
      if (payload)
        result.push(
          (language === 'json' || untrusted
            ? json(payload, context, untrusted ? triggerPayloadKeys : undefined)
            : undefined) ?? plain(payload, context, { code: Boolean(fence) })
        );
      payload = '';
    };
    for (const line of value.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      const delimiter = /^([ \t]*(?:>[ \t]*)*)(`{3,}|~{3,})([\w+-]*)/.exec(line);
      if (
        delimiter &&
        (!fence || (fence[0] === delimiter[2][0] && fence.length <= delimiter[2].length))
      ) {
        const wasOpen = Boolean(fence);
        flush();
        fence = wasOpen ? undefined : delimiter[2];
        language = delimiter[3].toLowerCase();
        const lead = delimiter[1] + delimiter[2];
        result.push(
          lead +
            (languages.has(language) ? delimiter[3] : plain(delimiter[3], context)) +
            plain(line.slice(delimiter[0].length), context)
        );
      } else if (/^\s*<\/?untrusted_event_data>\s*$/.test(line)) {
        flush();
        untrusted = !line.includes('</');
        result.push(line);
      } else if (fence || untrusted) payload += line;
      else if (toolMarker.test(line)) result.push(plain(line, context));
      else {
        const trigger = /^([ \t]*Reactive trigger context:)([^\r\n]*)(\r?\n)?$/.exec(line);
        if (trigger)
          result.push(
            trigger[1] +
              trigger[2]
                .split(/((?:^|,\s*|^\s+)(?:trigger|source|kind|triage)=)/)
                .map((v, idx, parts) =>
                  idx % 2
                    ? v
                    : /^\s*trigger=$/.test(parts[idx - 1] ?? '')
                      ? opaqueId(v)
                      : plain(v, context)
                )
                .join('') +
              (trigger[3] ?? '')
          );
        else result.push(html(line, context, true, options));
      }
    }
    flush();
    return result.join('');
  }
  function html(value, context, markdown = false, options = {}) {
    let start = 0,
      inCode = false,
      language = '',
      inToolMarker = false,
      indexAfterMarker = false,
      inListItem = false,
      taskStart = false;
    const run = (v) =>
      withEntities(v, (decoded) => {
        if (inToolMarker) return tool(decoded);
        const task = taskStart
          ? /^[ \t]*(?:\r?\n[ \t]*)?\[[ xX]\](?=[ \t])/.exec(decoded)?.[0]
          : '';
        if (task) return task + plain(decoded.slice(task.length), context, options);
        if (indexAfterMarker) {
          const index = /^[^\S\n]*\[\d+\](?:[^\S\n]*⏳)?/u.exec(decoded)?.[0] ?? '';
          return index + plain(decoded.slice(index.length), context);
        }
        if (inCode && language === 'json')
          return json(decoded, context) ?? plain(decoded, context, { code: true });
        if (markdown)
          return decoded.replace(/(`+)([^`\r\n]+)\1|[^`]+|`/g, (v, delimiter, core) =>
            delimiter && !v.startsWith('🔧')
              ? delimiter + plain(core, context, { code: true }) + delimiter
              : plain(v, context, options)
          );
        if (decoded.trim().startsWith('Reactive trigger context:')) return text(decoded, context);
        return plain(decoded, context, { code: inCode, ...options });
      });
    const result = [];
    for (const match of value.matchAll(tagToken)) {
      const [tag] = match;
      const stem = /^<\/?([a-z][^\s/<>]*)/i.exec(tag);
      const name = stem?.[1].toLowerCase();
      if (markdown && (!name || !tags.has(name))) continue;
      const previous = value.slice(start, match.index);
      result.push(run(previous));
      start = match.index + tag.length;
      if (name === 'li') inListItem = !tag.startsWith('</');
      taskStart =
        inListItem &&
        (name === 'li' || (name === 'p' && !tag.startsWith('</') && !previous.trim()));
      indexAfterMarker = inToolMarker && name === 'code' && tag.startsWith('</');
      if (name === 'code')
        inToolMarker =
          !tag.startsWith('</') &&
          /🔧(?:[^\S\n]|&nbsp;)*$/u.test(previous) &&
          /^[\w.-]+<\/code>[^\S\n]*\[\d+\]/.test(value.slice(start));
      if (name === 'code' || name === 'pre') inCode = !tag.startsWith('</');
      if (name === 'code')
        language = /\bclass=["']language-([\w+-]+)/i.exec(tag)?.[1]?.toLowerCase() ?? '';
      if (tag.startsWith('<!--')) {
        result.push(
          `<!--${plain(tag.slice(4, tag.endsWith('-->') ? -3 : undefined), context)}${tag.endsWith('-->') ? '-->' : ''}`
        );
        continue;
      }
      if (!name) {
        result.push(plain(tag, context));
        continue;
      }
      const head = tags.has(name) ? stem[0] : `${tag.startsWith('</') ? '</' : '<'}x-replay`;
      const attrs = tag
        .slice(stem[0].length)
        .replace(
          /(\s+)([^\s=<>/]+)(?:(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
          (all, whitespace, attr, equal, raw, dq, sq, uq) => {
            const key = attr.toLowerCase();
            if (!htmlAttributes.has(key)) {
              count('unrecognized_html_attributes');
              return '';
            }
            if (raw === undefined) return key === 'open' || key === 'data-mx-emoticon' ? all : '';
            const quoted = dq !== undefined || sq !== undefined,
              content = dq ?? sq ?? uq;
            if (safeAttr(key, content)) return all;
            if (key === 'style' && safeStyle(content)) return all;
            if (
              key === 'class' &&
              content
                .trim()
                .split(/\s+/)
                .every(
                  (c) =>
                    c === 'hljs' ||
                    /^footnote(?:s)?-(?:ref|sep|list|item|backref)$/.test(c) ||
                    c === 'footnotes' ||
                    /^hljs-(?:keyword|string|number|comment|literal|title)$/.test(c) ||
                    (c.startsWith('language-') && languages.has(c.slice(9).toLowerCase()))
                )
            )
              return all;
            const val = withEntities(content, (v) => {
              if (/^(?:href|src|cite|poster|data-canonical-src)$/.test(key))
                return v.trim().startsWith('#')
                  ? pathPart(v)
                  : /^(?:[a-z]+:\/\/|mailto:|www\.)/i.test(v)
                    ? rewriteUrl(v)
                    : pathPart(v);
              if (key === 'data-mindroom-paste-id') return opaqueId(v);
              if (key === 'data-mindroom-paste-file') return pasteName(v);
              if (key === 'data-md') return text(v, context);
              return plain(v, context);
            });
            return whitespace + attr + equal + (quoted ? raw[0] + val + raw.at(-1) : val);
          }
        );
      result.push(head + attrs);
    }
    result.push(run(value.slice(start)));
    return result.join('');
  }
  const context = () => ({ words: new Map(), emoji: new Map() });
  return {
    alias: opaqueId,
    agent,
    blurhash,
    context,
    count,
    emoji,
    html,
    id,
    model,
    number,
    orderEvents,
    pasteName,
    isId: (v) => mxid.test(v),
    isOpaque,
    json,
    plain,
    text,
    url: rewriteUrl,
    viewerAlias,
    server,
    tool,
    pathPart,
  };
}
