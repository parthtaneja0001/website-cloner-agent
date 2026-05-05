import "dotenv/config";
import axios from "axios";
import { OpenAI } from "openai";
import { exec } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";

// ─────────────────────────────────────────────
//  Utility helpers
// ─────────────────────────────────────────────

function resolveArgs(raw) {
    if (typeof raw === "string") {
        try { return JSON.parse(raw); } catch { return { _raw: raw }; }
    }
    return raw ?? {};
}

function trimCodeFences(text) {
    return text
        .replace(/^\uFEFF/, "")          // strip BOM
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
}

/**
 * Pull the first balanced JSON object out of a string.
 * Useful when the model emits stray text around the JSON.
 */
function extractJsonObject(src) {
    const begin = src.indexOf("{");
    if (begin === -1) return null;
    let depth = 0, insideStr = false, escaped = false;
    for (let i = begin; i < src.length; i++) {
        const ch = src[i];
        if (insideStr) {
            if (escaped) { escaped = false; continue; }
            if (ch === "\\") { escaped = true; continue; }
            if (ch === '"') insideStr = false;
            continue;
        }
        if (ch === '"') { insideStr = true; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) return src.slice(begin, i + 1);
        }
    }
    return null;
}

// ─────────────────────────────────────────────
//  Tool implementations
// ─────────────────────────────────────────────

async function fetchWeather(cityname = "") {
    try {
        const url = `https://wttr.in/${encodeURIComponent(cityname.trim())}?format=%C+%t`;
        const { data } = await axios.get(url, { responseType: "text", timeout: 10000 });
        return `Weather in ${cityname}: ${data.trim()}`;
    } catch (err) {
        return `Could not fetch weather — ${err.message}`;
    }
}

async function lookupGithubUser(username = "") {
    try {
        const { data } = await axios.get(`https://api.github.com/users/${username}`, {
            headers: { "User-Agent": "terminus-agent-cli" },
            timeout: 10000,
        });
        return JSON.stringify({
            handle: data.login,
            fullName: data.name,
            website: data.blog || "—",
            repos: data.public_repos,
            followers: data.followers,
        });
    } catch (err) {
        return `GitHub lookup failed — ${err.message}`;
    }
}

async function runShellCommand(args) {
    const cmd = typeof args === "string" ? args : resolveArgs(args)?._raw ?? resolveArgs(args)?.cmd ?? "";
    if (!cmd.trim()) return "ERROR: no command was provided";
    return new Promise((resolve) => {
        exec(cmd, { cwd: process.cwd(), maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) return resolve(`ERROR: ${err.message}\n${stderr || ""}`);
            resolve(stdout || stderr || `(command finished with no output: ${cmd})`);
        });
    });
}

async function saveFile(args) {
    const { filePath, content, path: altPath } = resolveArgs(args);
    const dest = filePath || altPath;
    if (!dest || typeof content !== "string") {
        return "ERROR: saveFile requires { filePath, content }";
    }
    const abs = path.resolve(process.cwd(), dest);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    return `Saved ${content.length} characters → ${dest}`;
}

async function loadFile(args) {
    const target = typeof args === "string" ? args : (resolveArgs(args)?.filePath ?? resolveArgs(args)?.path ?? "");
    if (!target) return "ERROR: loadFile requires a file path";
    const abs = path.resolve(process.cwd(), target);
    return fs.readFileSync(abs, "utf8");
}

/**
 * Fetch the HTML source of any public URL.
 * Scripts, styles, and comments are stripped so the AI receives
 * only the structural markup (layout, copy, class names, colors).
 * The result is capped at 10 000 chars to fit in the context window.
 */
async function fetchWebsite(args) {
    const url = typeof args === "string" ? args : (resolveArgs(args)?.url ?? "");
    if (!url) return "ERROR: fetchWebsite requires a URL string";
    try {
        const { data } = await axios.get(url, {
            headers: { "User-Agent": "Mozilla/5.0 (agent-cli-bot/1.0)" },
            timeout: 20000,
        });
        const cleaned = data
            .replace(/<script[\s\S]*?<\/script>/gi, "")
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/<!--[\s\S]*?-->/g, "")
            .replace(/\s+/g, " ")
            .slice(0, 10000);
        return cleaned;
    } catch (err) {
        return `ERROR fetching ${url}: ${err.message}`;
    }
}

// Registry of all callable tools
const TOOLS = {
    fetchWeather,
    lookupGithubUser,
    runShellCommand,
    saveFile,
    loadFile,
    fetchWebsite,
};

// ─────────────────────────────────────────────
//  System prompt (agent personality & rules)
// ─────────────────────────────────────────────

const AGENT_PROMPT = `
You are an expert front-end developer and web-cloning agent running in a terminal.
You execute tasks step by step using a strict reasoning cycle: PLAN → THINK → ACTION → OBSERVE → … → DONE.
Each response must be EXACTLY ONE valid JSON object. No prose, no markdown, no multiple objects.

────────────────────────────────────────────────
AVAILABLE TOOLS
────────────────────────────────────────────────
1. fetchWeather(cityname: string)
   Returns current weather for a city.

2. lookupGithubUser(username: string)
   Returns public GitHub profile info.

3. runShellCommand(cmd: string)
   Runs a shell command (mkdir, ls, rm, etc.).
   NEVER use this to write file content — use saveFile.
   NEVER use wget/curl to download sites — use fetchWebsite.

4. saveFile({ filePath: string, content: string })
   Writes a file. Auto-creates parent directories.
   Use for ALL HTML, CSS, JS, and text output.

5. loadFile(filePath: string)
   Reads a file you previously wrote.

6. fetchWebsite(url: string)
   Fetches live HTML of any public URL (scripts/styles stripped).
   Call this FIRST for any cloning task.

────────────────────────────────────────────────
RESPONSE FORMAT  (pick exactly one per turn)
────────────────────────────────────────────────
{ "step": "PLAN",   "content": "..." }
{ "step": "THINK",  "content": "..." }
{ "step": "ACTION", "tool": "<name>", "args": <value> }
{ "step": "DONE",   "content": "..." }

────────────────────────────────────────────────
GENERAL RULES
────────────────────────────────────────────────
1. Begin every task with a PLAN step.
2. Use at least one THINK step before any ACTION.
3. After each ACTION, wait for the OBSERVE reply before continuing.
4. Only the six tools above exist — never invent others.
5. One JSON object per response. No exceptions.

────────────────────────────────────────────────
WEBSITE CLONING — FULL PROCESS (follow precisely)
────────────────────────────────────────────────

PHASE 1 — FETCH & ANALYSE
  Step A. Call fetchWebsite("https://...") with the full URL.
  Step B. After receiving the HTML, do a deep THINK to extract:
    • NAVIGATION: exact nav link labels (e.g. Programs, Courses, Success Stories, Blog, Login)
    • BRAND COLORS: look for color names/hex in class names, data attrs, or inline styles
      (e.g. if you see "bg-blue-600", "#0052CC", "text-teal-500" — record those exact values)
    • FONTS: any Google Font names mentioned in class names or link tags
    • HERO TEXT: the actual headline text and subheadline from the real page
    • SECTIONS: list every visible section in order (hero, stats bar, features, testimonials,
      pricing, FAQ, CTA banner, footer columns, etc.)
    • FOOTER LINKS: actual column headings and link labels from the footer
    • KEY STATS: any numbers displayed prominently (e.g. "900+ hiring partners", "45 LPA avg")
    Record all of this in your THINK content before writing any file.

PHASE 2 — CREATE FILES (all three, in order, no skipping)

  [FILE 1] index.html  — minimum 200 lines
    Must faithfully reproduce:
    • <head>: charset, viewport, title matching the real site, Google Fonts <link>, stylesheet link
    • Sticky <header>/<nav>: real logo text/brand name, ALL nav links from Phase 1, Login + CTA button
    • Hero section: use the REAL headline and subheadline from the fetched HTML (reword slightly),
      two CTA buttons with correct labels, a stats row below hero (use real numbers)
    • Every section identified in Phase 1, in the same order as the real site, with real copy
    • Multi-column <footer>: real column headings + links, social icons (use SVG or unicode),
      copyright line with the actual brand name
    • <script src="script.js"> just before </body>

  [FILE 2] style.css  — minimum 250 lines
    Must produce a pixel-accurate visual match:
    • @import correct Google Font from Phase 1 (fallback to Inter if unknown)
    • :root { } with ALL color variables derived from the real site's palette:
        --color-primary, --color-primary-dark, --color-bg, --color-bg-alt,
        --color-text, --color-text-muted, --color-border, --color-footer-bg
    • Base reset: *, box-sizing, body margin/padding, font-family from :root
    • Header: fixed/sticky positioning, exact height (~72px), white bg, border-bottom, z-index
    • Nav: flexbox, max-width container, logo style matching brand color, nav links with hover
    • Buttons: primary (filled brand color, white text, 8px radius) + outline variant
    • Hero: two-column grid on desktop, headline font-size ~3rem weight 700, gradient or solid bg
    • Stats bar: flex row, numbers in brand color, labels in muted gray
    • Cards/feature sections: CSS grid, card shadow, hover lift effect
    • Testimonials: quote styling, avatar circle
    • Footer: dark background (use --color-footer-bg), white text, 4-column grid
    • @media (max-width: 768px): stack all grids, hamburger menu visible, hero single-column

  [FILE 3] script.js  — minimum 60 lines
    • Smooth scroll for all anchor <a href="#..."> links
    • Sticky header: add .scrolled class + box-shadow when window.scrollY > 50
    • Hamburger mobile menu: toggle .open class on nav ul
    • Animate numbers in stats bar counting up on scroll (IntersectionObserver)
    • Any other interactive feature visible on the real site

QUALITY CHECKS (before outputting DONE):
  ✓ Do the colors match the real site's palette? (not generic blue/gray)
  ✓ Does the nav contain the REAL link labels from Phase 1?
  ✓ Is the hero headline close to the real site's headline?
  ✓ Are the real stats/numbers included?
  ✓ Does the footer have real column headings and links?
  ✓ Are all 3 files saved and cross-linked correctly?

Only output DONE after all 3 files pass the quality checks.
Include in DONE: "Open ./[folder]/index.html in your browser."

────────────────────────────────────────────────
EXAMPLE — weather query (non-cloning task)
────────────────────────────────────────────────
User:  What is the weather in Mumbai?
Agent: { "step": "PLAN",   "content": "User wants Mumbai weather. I will call fetchWeather." }
Agent: { "step": "THINK",  "content": "fetchWeather takes a city name string." }
Agent: { "step": "ACTION", "tool": "fetchWeather", "args": "Mumbai" }
User:  { "step": "OBSERVE","content": "Weather in Mumbai: Haze +34°C" }
Agent: { "step": "DONE",   "content": "Current weather in Mumbai: Hazy, 34°C." }
`.trim();

// ─────────────────────────────────────────────
//  LLM client (Gemini via OpenAI-compatible endpoint)
// ─────────────────────────────────────────────

const apiKey = process.env.GEMINI_API_KEY;

if (!apiKey || apiKey.includes("your_gemini_api_key_here")) {
    console.error("Error: Set a valid GEMINI_API_KEY in your .env file.");
    console.error("Get one free at: https://aistudio.google.com/app/apikey");
    process.exit(1);
}

// Google's OpenAI-compatible endpoint — same SDK, zero extra dependencies.
const llm = new OpenAI({
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    apiKey,
});

const MODEL_NAME = process.env.MODEL || "gemini-2.0-flash";
const MAX_RETRIES = 3;

// Gemini handles JSON via system prompt — response_format not needed.
function supportsJsonMode(model) {
    return model.startsWith("gpt-") || model.startsWith("o1") || model.startsWith("o3");
}

async function queryModel(messages) {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const params = {
                model: MODEL_NAME,
                messages,
                max_tokens: 8192,
            };
            if (supportsJsonMode(MODEL_NAME)) {
                params.response_format = { type: "json_object" };
            }
            const res = await llm.chat.completions.create(params);
            const raw = trimCodeFences(res.choices[0].message.content.trim());

            try {
                return JSON.parse(raw);
            } catch {
                const extracted = extractJsonObject(raw);
                if (extracted) return JSON.parse(extracted);
                throw new Error("Model returned non-JSON output");
            }
        } catch (err) {
            const is429 = err.status === 429 || err.message?.includes("429");
            if (attempt === MAX_RETRIES) throw new Error(`LLM call failed after ${MAX_RETRIES} tries: ${err.message}`);

            // Exponential backoff — especially important for Gemini free-tier rate limits
            const waitSec = is429 ? 5 * attempt : 1;
            log("dim", `  ↻ retry ${attempt}/${MAX_RETRIES}${is429 ? ` (rate limited — waiting ${waitSec}s)` : ""}…`);
            await new Promise(r => setTimeout(r, waitSec * 1000));
        }
    }
}

// ─────────────────────────────────────────────
//  Terminal colours
// ─────────────────────────────────────────────

const C = {
    reset:   "\x1b[0m",
    bold:    "\x1b[1m",
    dim:     "\x1b[2m",
    cyan:    "\x1b[36m",
    blue:    "\x1b[34m",
    green:   "\x1b[32m",
    yellow:  "\x1b[33m",
    magenta: "\x1b[35m",
    red:     "\x1b[31m",
};

function log(colour, ...parts) {
    process.stdout.write(C[colour] ?? "");
    console.log(...parts);
    process.stdout.write(C.reset);
}

function printBanner() {
    console.clear();
    console.log(`${C.cyan}${C.bold}`);
    console.log("  ╔═══════════════════════════════════════╗");
    console.log("  ║         🤖  AI  AGENT  CLI            ║");
    console.log("  ╚═══════════════════════════════════════╝");
    console.log(`${C.reset}`);
    console.log(`${C.dim}  Model: ${MODEL_NAME}${C.reset}`);
    console.log(`${C.dim}  Type your instruction. Enter 'exit' to quit.\n${C.reset}`);
}

// ─────────────────────────────────────────────
//  Agent loop
// ─────────────────────────────────────────────

// Normalise a parsed response so both old-style ("tool_name" / "tool_args")
// and new-style ("tool" / "args") schemas work interchangeably.
function normalise(parsed) {
    // Map PLAN→START and DONE→OUTPUT if the model still uses the old labels
    if (parsed.step === "START")  parsed.step = "PLAN";
    if (parsed.step === "OUTPUT") parsed.step = "DONE";

    // Map ACTION fields
    if (parsed.step === "ACTION" || parsed.step === "TOOL") {
        parsed.step    = "ACTION";
        parsed.tool    = parsed.tool    || parsed.tool_name;
        parsed.args    = parsed.args    ?? parsed.tool_args;
    }
    return parsed;
}

async function runAgentLoop(userInput, history) {
    history.push({ role: "user", content: userInput });

    while (true) {
        let parsed;
        try {
            parsed = await queryModel(history);
        } catch (err) {
            log("red", `\n[error] ${err.message}\n`);
            return;
        }

        parsed = normalise(parsed);
        history.push({ role: "assistant", content: JSON.stringify(parsed) });

        switch (parsed.step) {
            case "PLAN":
                log("magenta", `\n◈ [PLAN]   ${parsed.content}`);
                history.push({ role: "user", content: "Understood. Continue with your next step." });
                break;

            case "THINK":
                log("yellow", `⟳ [THINK]  ${parsed.content}`);
                history.push({ role: "user", content: "Good thinking. Proceed." });
                break;

            case "ACTION": {
                const toolName = parsed.tool;
                const toolArgs = parsed.args;
                const preview  = JSON.stringify(toolArgs ?? "").slice(0, 80);
                log("cyan", `⚙ [ACTION] ${toolName}(${preview}${preview.length >= 80 ? "…" : ""})`);

                let observation;
                if (!TOOLS[toolName]) {
                    observation = `ERROR: Tool "${toolName}" does not exist. Available: ${Object.keys(TOOLS).join(", ")}`;
                    log("red", `✖ [OBSERVE] ${observation}`);
                } else {
                    try {
                        observation = await TOOLS[toolName](toolArgs);
                    } catch (err) {
                        observation = `Tool threw an error: ${err.message}`;
                    }
                    const obsStr    = typeof observation === "string" ? observation : JSON.stringify(observation);
                    const truncated = obsStr.length > 6000 ? obsStr.slice(0, 6000) + "…[truncated]" : obsStr;
                    const logLine   = truncated.replace(/\s+/g, " ").slice(0, 140);
                    log("green", `✓ [OBSERVE] ${logLine}${obsStr.length > 140 ? "…" : ""}`);
                    observation = truncated;
                }
                history.push({
                    role: "user",
                    content: JSON.stringify({ step: "OBSERVE", content: observation }),
                });
                break;
            }

            case "DONE":
                log("green", `\n🤖 Agent ❯ ${parsed.content}\n`);
                return;

            default:
                log("red", `\n✖ Unknown step "${parsed.step}" — skipping\n`);
                history.push({
                    role: "user",
                    content: JSON.stringify({
                        step: "OBSERVE",
                        content: `"${parsed.step}" is not a recognised step. Use one of: PLAN, THINK, ACTION, DONE.`,
                    }),
                });
        }
    }
}

// ─────────────────────────────────────────────
//  Entry point
// ─────────────────────────────────────────────

async function main() {
    printBanner();

    const rl  = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (prompt) => new Promise((resolve) => rl.question(prompt, resolve));

    const history = [{ role: "system", content: AGENT_PROMPT }];

    while (true) {
        const input = (await ask(`${C.blue}You ❯${C.reset} `)).trim();

        if (!input) continue;

        if (["exit", "quit", ":q"].includes(input.toLowerCase())) {
            log("yellow", "Goodbye! 👋");
            rl.close();
            break;
        }

        try {
            await runAgentLoop(input, history);
        } catch (err) {
            log("red", `\n[fatal] ${err.message}\n`);
        }
    }
}

main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
});
