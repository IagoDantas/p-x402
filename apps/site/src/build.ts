// Builds the documentation part of p-x402.com from the repository's Markdown.
//
// Writes, under docs/ (the directory wrangler.jsonc serves):
//   docs/docs/index.html            the documentation index, at /docs/
//   docs/docs/<slug>/index.html     one HTML page per document, at /docs/<slug>/
//   docs/docs/<slug>.md             the same document as Markdown, at /docs/<slug>.md
//   docs/llms.txt                   the root llms.txt with links pointing at p-x402.com
//   docs/llms-full.txt              every published document in one file
//   docs/sitemap.xml                landing pages and documentation pages
//
// The Markdown sources stay where they are; run `bun run site` after changing one of them
// (or the root llms.txt) and commit the output. Never edit the generated files by hand.

import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, posix, resolve } from "node:path"

// Bun.markdown arrived in Bun 1.3.8. Without it the build would fail halfway; stop before writing.
if (typeof Bun === "undefined" || typeof Bun.markdown?.html !== "function") {
  const version = typeof Bun === "undefined" ? "not Bun" : `Bun ${Bun.version}`
  console.error(
    `site: needs Bun 1.3.8 or later (Bun.markdown); this is ${version}. Run \`bun upgrade\`. Nothing was written.`,
  )
  process.exit(1)
}

const ROOT = resolve(import.meta.dir, "../../..")
const SITE = "https://p-x402.com"
const REPO_BLOB = "https://github.com/IagoDantas/p-x402/blob/main/"
const OUT_DOCS = join(ROOT, "docs/docs")

type Lang = "pt-BR" | "en"

interface Page {
  slug: string
  src: string
  lang: Lang
  /** Overrides the document's own "# " title and first paragraph, when those read badly as page metadata. */
  title?: string
  description?: string
}

// Order is the order of the documentation index and of llms-full.txt.
const PAGES: Page[] = [
  {
    slug: "for-agents",
    src: "docs/for-agents.md",
    lang: "en",
    title: "p-x402 for AI agents: pay an API with Pix",
    description:
      "How an AI agent pays an API that uses p-x402, and how to sell through one: the 402 with a Pix charge, the retry with PAYMENT-SIGNATURE, receipts, error codes.",
  },
  {
    slug: "inicio-rapido",
    src: "docs/inicio-rapido.md",
    lang: "pt-BR",
    title: "Início rápido: cobrar e pagar com Pix via x402",
    description:
      "Cobre por uma rota e pague por ela em TypeScript e em Python, na sua máquina, com o PSP mock: sem conta, sem chave e sem dinheiro.",
  },
  {
    slug: "protocolo",
    src: "docs/protocolo.md",
    lang: "pt-BR",
    title: "Referência do protocolo x402 com Pix",
    description:
      "Os headers PAYMENT-REQUIRED, PAYMENT-SIGNATURE e PAYMENT-RESPONSE, cada campo, os endpoints do facilitator, os códigos de erro e as regras do fluxo do p-x402.",
  },
  {
    slug: "arquitetura",
    src: "docs/arquitetura.md",
    lang: "pt-BR",
    title: "Arquitetura do p-x402",
    description:
      "As peças do p-x402 e um diagrama de sequência por fluxo: compra por chamada, falha do handler, reuso do pagamento, webhook e estorno, crédito pré-pago.",
  },
  {
    slug: "facilitator",
    src: "docs/facilitator.md",
    lang: "pt-BR",
    title: "Operar um facilitator Pix do p-x402",
    description:
      "Variáveis de ambiente, stores em memória e SQLite, AbacatePay e o webhook, limites e quais dados pessoais o facilitator guarda e não guarda.",
  },
  {
    slug: "prepaid-credit",
    src: "docs/prepaid-credit.md",
    lang: "en",
    title: "Prepaid credit: one Pix deposit, many API calls",
    description:
      "One Pix deposit to one seller, then many calls debited from a ledger at the facilitator, each with a signed Ed25519 voucher. Guide, status and full contract.",
  },
  {
    slug: "python-sdk",
    src: "sdks/python/README.md",
    lang: "en",
    title: "p-x402 Python SDK: client and FastAPI paywall",
    description:
      "Python SDK for p-x402: an httpx client that pays 402 responses with Pix under a spending policy, and a FastAPI/Starlette paywall for sellers.",
  },
  {
    slug: "test-vectors",
    src: "spec/test-vectors/README.md",
    lang: "en",
    title: "p-x402 test vectors for other SDKs",
    description:
      "Language-neutral test vectors for the p-x402 wire protocol (x402 v2, pix:br, BRL), generated from the TypeScript code, to build an SDK in another language.",
  },
  {
    slug: "problema",
    src: "docs/README.MD",
    lang: "pt-BR",
    title: "Por que Pix no x402: problema e motivação",
    description:
      "O problema de cobrar APIs por chamada no Brasil, a solução do p-x402 com Pix no x402, os princípios de desenho e o escopo no Hack Brasil 2026.",
  },
]

const BY_SRC = new Map(PAGES.map((p) => [p.src, p]))

const UI = {
  "pt-BR": {
    home: "Início",
    docs: "Documentação",
    agents: (md: string) =>
      `Para agentes de IA: o índice de tudo está em <a href="/llms.txt">/llms.txt</a>, o texto completo em <a href="/llms-full.txt">/llms-full.txt</a> e esta página em <a href="${md}">Markdown</a>.`,
    source: "Ver a fonte no GitHub",
    mermaid: "Diagrama em Mermaid (código-fonte):",
    updated: "Atualizado em",
    footer: "Demonstração em sandbox, com dados fictícios. Pix é marca do Banco Central do Brasil.",
    english: "em inglês",
  },
  en: {
    home: "Home",
    docs: "Documentation",
    agents: (md: string) =>
      `For AI agents: the index of everything is at <a href="/llms.txt">/llms.txt</a>, the full text at <a href="/llms-full.txt">/llms-full.txt</a>, and this page as <a href="${md}">Markdown</a>.`,
    source: "View the source on GitHub",
    mermaid: "Mermaid diagram (source):",
    updated: "Updated",
    footer: "Sandbox demo with fictitious data. Pix is a trademark of Banco Central do Brasil.",
    english: "in English",
  },
} as const

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n")
}

/** Every output, by path from the root. Nothing touches the disk until the whole build succeeded. */
const outputs = new Map<string, string>()

function write(rel: string, content: string): void {
  outputs.set(rel, content)
}

/**
 * Writes docs/docs/ into a staging directory and swaps it in, then writes the other files. A build
 * that throws leaves every committed file as it was.
 */
function flush(): void {
  const staging = join(ROOT, "docs/.docs-build")
  const previous = join(ROOT, "docs/.docs-previous")
  rmSync(staging, { recursive: true, force: true })
  rmSync(previous, { recursive: true, force: true })
  try {
    for (const [rel, content] of outputs) {
      if (!rel.startsWith("docs/docs/")) continue
      const file = join(staging, rel.slice("docs/docs/".length))
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
    try {
      if (existsSync(OUT_DOCS)) renameSync(OUT_DOCS, previous)
      renameSync(staging, OUT_DOCS)
    } catch (error) {
      // Windows refuses to rename a directory that a file watcher (an editor, a terminal) holds
      // open. The staging copy is complete by now, so replace the contents in place instead.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "EPERM" && code !== "EBUSY") throw error
      if (existsSync(previous) && !existsSync(OUT_DOCS)) renameSync(previous, OUT_DOCS)
      for (const entry of readdirSync(OUT_DOCS)) {
        rmSync(join(OUT_DOCS, entry), { recursive: true, force: true })
      }
      cpSync(staging, OUT_DOCS, { recursive: true })
      rmSync(staging, { recursive: true, force: true })
    }
  } catch (error) {
    if (!existsSync(OUT_DOCS) && existsSync(previous)) renameSync(previous, OUT_DOCS)
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
  rmSync(previous, { recursive: true, force: true })
  for (const [rel, content] of outputs) {
    if (rel.startsWith("docs/docs/")) continue
    const file = join(ROOT, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
}

const today = new Date().toISOString().slice(0, 10)

/** Date of the last commit that touched a file, or today when it has uncommitted changes. */
function lastModified(rel: string): string {
  const dirty = spawnSync("git", ["status", "--porcelain", "--", rel], {
    cwd: ROOT,
    encoding: "utf8",
  })
  if (dirty.stdout.trim() !== "") return today
  const log = spawnSync("git", ["log", "-1", "--format=%cs", "--", rel], {
    cwd: ROOT,
    encoding: "utf8",
  })
  return log.stdout.trim() || today
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
}

/** GitHub's heading anchor: lowercase, punctuation dropped, each space a hyphen. */
function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")
}

/** Plain text of a Markdown fragment, for titles and descriptions. */
function plain(md: string): string {
  return md
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]/g, "")
    .replace(/^>\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}

function titleOf(md: string, src: string): string {
  const h1 = md.match(/^# (.+)$/m)
  if (!h1?.[1]) throw new Error(`${src} has no "# " title`)
  return plain(h1[1])
}

function descriptionOf(md: string): string {
  const blocks = md.split(/\n{2,}/)
  for (const block of blocks) {
    const b = block.trim()
    if (!b || /^(#|\||```|- |\* |\d+\. |<|---)/.test(b)) continue
    const text = plain(b)
    if (text.length < 40) continue
    if (text.length <= 158) return text
    const cut = text.slice(0, 155)
    return `${cut.slice(0, cut.lastIndexOf(" "))}…`
  }
  return ""
}

type LinkTarget = "html" | "md"

/** Rewrites relative links so they work on p-x402.com: published documents become pages, the rest GitHub. */
function rewriteLinks(md: string, page: Page, target: LinkTarget): string {
  const parts = md.split(/(^```[\s\S]*?^```)/m)
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part // fenced code block
      return part.replace(
        /(!?)\[([^\]]*)\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g,
        (all, bang, text, href, title) => {
          if (/^(https?:|mailto:|#)/.test(href)) return all
          const [rawPath = "", rawHash] = href.split("#")
          const path = posix.normalize(
            posix.join(posix.dirname(page.src), decodeURIComponent(rawPath)),
          )
          const hash = rawHash ? `#${decodeURIComponent(rawHash)}` : ""
          const doc = BY_SRC.get(path)
          let url: string
          if (doc && !bang) {
            url = target === "html" ? `/docs/${doc.slug}/${hash}` : `${SITE}/docs/${doc.slug}.md`
          } else if (bang) {
            url = `https://raw.githubusercontent.com/IagoDantas/p-x402/main/${path}`
          } else {
            url = `${REPO_BLOB}${path}${hash}`
          }
          return `${bang}[${text}](${url.replace(/ /g, "%20")}${title})`
        },
      )
    })
    .join("")
}

function renderHtml(md: string, lang: Lang): string {
  let html = Bun.markdown.html(md)
  const seen = new Map<string, number>()
  html = html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_all, level: string, inner: string) => {
    const base = slugify(decodeEntities(inner.replace(/<[^>]+>/g, "")))
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    const id = n === 0 ? base : `${base}-${n}`
    const anchor = level === "1" ? "" : ` <a class="anchor" href="#${id}" aria-hidden="true">#</a>`
    return `<h${level} id="${id}">${inner}${anchor}</h${level}>`
  })
  html = html
    .replace(/<table>/g, '<div class="table"><table>')
    .replace(/<\/table>/g, "</table></div>")
    .replace(
      /<pre><code class="language-mermaid">/g,
      `<p class="note">${UI[lang].mermaid}</p><pre><code class="language-mermaid">`,
    )
  return html
}

const ORGANIZATION = {
  "@type": "Organization",
  "@id": `${SITE}/#org`,
  name: "p-x402",
  url: `${SITE}/`,
  logo: `${SITE}/logo.png`,
  sameAs: ["https://github.com/IagoDantas/p-x402"],
}

// One definition, worded the same everywhere (GitHub description, README, landing, llms.txt),
// so that a page an AI reads on its own still says what p-x402 is and where to start.
function about(page: Page): { html: string; md: string } {
  if (page.lang === "en") {
    const next =
      page.slug === "for-agents"
        ? { url: "/docs/inicio-rapido/", text: "quickstart (in Portuguese)" }
        : { url: "/docs/for-agents/", text: "guide for AI agents" }
    const lead =
      "is x402 v2 with Pix: APIs charge per call in Brazilian reais and AI agents pay with Pix, no sign-up or API key. Open source, with TypeScript and Python SDKs."
    return {
      html: `<p class="about"><strong>p-x402</strong> ${lead} Start with the <a href="${next.url}">${next.text}</a>.</p>`,
      md: `> **p-x402** ${lead} Start with the [${next.text}](${SITE}${next.url}).`,
    }
  }
  const next =
    page.slug === "inicio-rapido"
      ? { url: "/docs/protocolo/", text: "referência do protocolo" }
      : { url: "/docs/inicio-rapido/", text: "início rápido" }
  const lead =
    "é a implementação open source do protocolo x402 v2 com Pix: APIs cobram em reais por chamada e agentes de IA pagam com Pix, sem cadastro nem chave de API. SDKs em TypeScript e Python."
  const verb = page.slug === "inicio-rapido" ? "Depois, veja a" : "Comece pelo"
  return {
    html: `<p class="about"><strong>p-x402</strong> ${lead} ${verb} <a href="${next.url}">${next.text}</a>.</p>`,
    md: `> **p-x402** ${lead} ${verb} [${next.text}](${SITE}${next.url}).`,
  }
}

/** Puts the definition right after the page's h1. */
function withAboutHtml(html: string, page: Page): string {
  const i = html.indexOf("</h1>")
  if (i < 0) throw new Error(`${page.src} renders no h1`)
  return `${html.slice(0, i + 5)}\n${about(page).html}${html.slice(i + 5)}`
}

/** Puts the definition right after the document's "# " title. */
function withAboutMd(md: string, page: Page): string {
  return md.replace(/^# .+$/m, (h1) => `${h1}\n\n${about(page).md}`)
}

function jsonLd(data: unknown): string {
  return `<script type="application/ld+json">\n${JSON.stringify(data, null, 2).replace(/</g, "\\u003c")}\n</script>`
}

const STYLE = `
  @font-face { font-family: "Big Shoulders Display"; src: url("/fonts/BigShouldersDisplay-latin-var.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }
  @font-face { font-family: "Schibsted Grotesk"; src: url("/fonts/SchibstedGrotesk-latin-var.woff2") format("woff2"); font-weight: 400 900; font-display: swap; }
  @font-face { font-family: "IBM Plex Mono"; src: url("/fonts/IBMPlexMono-latin-400.woff2") format("woff2"); font-weight: 400; font-display: swap; }
  @font-face { font-family: "IBM Plex Mono"; src: url("/fonts/IBMPlexMono-latin-600.woff2") format("woff2"); font-weight: 600; font-display: swap; }
  :root {
    --field: #072a2e; --field-2: #041c1f; --paper: #eef4f1; --paper-2: #dce7e3;
    --print: #1b2f31; --print-2: #3a5250; --cyan: #5eebd6; --on-field: #e7f1ee; --on-field-2: #a9c9c4;
    --paid-text: #0a6b61; --line: rgba(27,47,49,.18);
    --display: "Big Shoulders Display", "Arial Narrow", Impact, sans-serif;
    --sans: "Schibsted Grotesk", system-ui, -apple-system, "Segoe UI", sans-serif;
    --mono: "IBM Plex Mono", ui-monospace, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html { scroll-padding-top: 80px; }
  body { margin: 0; background: var(--paper); color: var(--print); font: 17px/1.65 var(--sans); }
  a { color: var(--paid-text); text-underline-offset: 3px; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 0 32px; }
  nav { position: sticky; top: 0; z-index: 10; background: var(--field); color: var(--on-field); }
  nav .wrap { display: flex; align-items: center; gap: 24px; height: 60px; }
  nav a { color: var(--on-field-2); text-decoration: none; font-size: 14.5px; }
  nav a:hover { color: var(--on-field); }
  .logo { display: flex; align-items: center; gap: 10px; font: 600 16px var(--mono); color: var(--on-field); margin-right: auto; }
  .logo b { font: 900 22px/1 var(--display); background: var(--paper); color: var(--field); padding: 3px 6px 2px; }
  .crumbs { font: 13px var(--mono); color: var(--print-2); margin: 36px 0 0; }
  .crumbs a { color: inherit; }
  .agents { font: 13px/1.6 var(--mono); color: var(--print-2); background: var(--paper-2); padding: 10px 14px; margin: 18px 0 0; }
  .agents a { color: inherit; }
  article { max-width: 780px; padding: 8px 0 72px; }
  article h1 { font: 800 clamp(40px, 6vw, 72px)/.95 var(--display); text-transform: uppercase; margin: 28px 0 24px; }
  article h2 { font: 800 clamp(28px, 3.4vw, 40px)/1 var(--display); text-transform: uppercase; margin: 56px 0 16px; }
  article h3 { font: 600 21px/1.3 var(--sans); margin: 36px 0 10px; }
  article h4 { font: 600 17px/1.3 var(--sans); margin: 28px 0 8px; }
  .anchor { color: var(--print-2); text-decoration: none; opacity: 0; font-weight: 400; }
  h2:hover .anchor, h3:hover .anchor, h4:hover .anchor, .anchor:focus { opacity: 1; }
  code { font: .86em var(--mono); background: var(--paper-2); padding: 1px 5px; }
  pre { background: var(--field-2); color: var(--on-field); padding: 18px 20px; overflow-x: auto; font-size: 14px; line-height: 1.55; }
  pre code { background: none; padding: 0; font-size: inherit; }
  blockquote { margin: 20px 0; padding: 4px 18px; border-left: 3px solid var(--paid-text); color: var(--print-2); }
  .table { overflow-x: auto; margin: 20px 0; }
  table { border-collapse: collapse; font-size: 15px; min-width: 100%; }
  th, td { text-align: left; vertical-align: top; padding: 8px 12px; border-bottom: 1px solid var(--line); }
  th { font-weight: 600; border-bottom: 2px solid var(--print); }
  .note { font: 13px var(--mono); color: var(--print-2); margin-bottom: 6px; }
  .about { font-size: 18px; color: var(--print); border-left: 3px solid var(--cyan); padding: 2px 0 2px 16px; margin: 0 0 28px; }
  .meta { font: 13px var(--mono); color: var(--print-2); border-top: 1px solid var(--line); padding-top: 18px; margin-top: 56px; }
  .meta a { color: inherit; }
  .index { list-style: none; padding: 0; margin: 32px 0 0; border-top: 1px solid var(--line); }
  .index li { padding: 18px 0; border-bottom: 1px solid var(--line); }
  .index a { font: 600 20px/1.3 var(--sans); color: var(--print); }
  .index p { margin: 6px 0 0; color: var(--print-2); }
  .tag { font: 12px var(--mono); background: var(--paper-2); padding: 1px 6px; margin-left: 8px; vertical-align: middle; }
  footer { background: var(--field-2); color: var(--on-field-2); font: 12.5px/1.7 var(--mono); padding: 28px 0 44px; }
  footer .wrap { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px 40px; }
  footer a { color: inherit; }
  :focus-visible { outline: 2px solid var(--paid-text); outline-offset: 2px; }
  @media (max-width: 720px) { .wrap { padding: 0 20px; } nav .hide-sm { display: none; } body { font-size: 16px; } }
`

interface Shell {
  lang: Lang
  title: string
  description: string
  canonical: string
  markdown?: string
  ld: unknown[]
  body: string
}

function shell(s: Shell): string {
  const ui = UI[s.lang]
  const md = s.markdown ? `\n<link rel="alternate" type="text/markdown" href="${s.markdown}">` : ""
  return `<!doctype html>
<html lang="${s.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(s.title)}</title>
<meta name="description" content="${escapeHtml(s.description)}">
<link rel="canonical" href="${s.canonical}">${md}
<link rel="alternate" type="text/plain" title="llms.txt" href="${SITE}/llms.txt">
<meta name="robots" content="index, follow, max-image-preview:large">
<meta name="theme-color" content="#072a2e">
<meta property="og:type" content="article">
<meta property="og:site_name" content="p-x402">
<meta property="og:locale" content="${s.lang === "en" ? "en_US" : "pt_BR"}">
<meta property="og:url" content="${s.canonical}">
<meta property="og:title" content="${escapeHtml(s.title)}">
<meta property="og:description" content="${escapeHtml(s.description)}">
<meta property="og:image" content="${SITE}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preload" href="/fonts/SchibstedGrotesk-latin-var.woff2" as="font" type="font/woff2" crossorigin>
<style>${STYLE}</style>
${s.ld.map(jsonLd).join("\n")}
</head>
<body>
<nav aria-label="${s.lang === "en" ? "Main" : "Principal"}">
  <div class="wrap">
    <a class="logo" href="/"><b>402</b>p-x402</a>
    <a href="/docs/">${ui.docs}</a>
    <a class="hide-sm" href="https://github.com/IagoDantas/p-x402">GitHub</a>
    <a class="hide-sm" href="https://p-x402-demo.fly.dev">Demo</a>
  </div>
</nav>
<main class="wrap">
${s.body}
</main>
<footer>
  <div class="wrap">
    <span><b>p-x402</b> · <a href="/">p-x402.com</a> · <a href="/docs/">${ui.docs}</a> · <a href="/llms.txt">llms.txt</a></span>
    <span>${ui.footer}</span>
  </div>
</footer>
</body>
</html>
`
}

function breadcrumbs(items: { name: string; url: string }[]): unknown {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: it.name,
      item: it.url,
    })),
  }
}

interface Built {
  page: Page
  title: string
  description: string
  lastmod: string
  mdForSite: string
}

function buildPage(page: Page): Built {
  const source = read(page.src)
  const title = page.title ?? titleOf(source, page.src)
  const description = page.description ?? descriptionOf(source)
  const lastmod = lastModified(page.src)
  const ui = UI[page.lang]
  const htmlUrl = `${SITE}/docs/${page.slug}/`
  const mdUrl = `/docs/${page.slug}.md`

  const mdForSite = withAboutMd(rewriteLinks(source, page, "md"), page)
  const body = `<p class="crumbs"><a href="/">${ui.home}</a> / <a href="/docs/">${ui.docs}</a></p>
<p class="agents">${ui.agents(mdUrl)}</p>
<article>
${withAboutHtml(renderHtml(rewriteLinks(source, page, "html"), page.lang), page)}
<p class="meta">${ui.updated} ${lastmod} · <a href="${REPO_BLOB}${page.src}">${ui.source}</a> · <a href="${mdUrl}">Markdown</a></p>
</article>`

  write(
    `docs/docs/${page.slug}/index.html`,
    shell({
      lang: page.lang,
      title: title.includes("p-x402") ? title : `${title} · p-x402`,
      description,
      canonical: htmlUrl,
      markdown: mdUrl,
      ld: [
        {
          "@context": "https://schema.org",
          "@type": "TechArticle",
          headline: title,
          description,
          inLanguage: page.lang,
          url: htmlUrl,
          dateModified: lastmod,
          isPartOf: { "@id": `${SITE}/#website` },
          about: { "@id": `${SITE}/#software` },
          author: ORGANIZATION,
          publisher: ORGANIZATION,
        },
        breadcrumbs([
          { name: "p-x402", url: `${SITE}/` },
          { name: UI["pt-BR"].docs, url: `${SITE}/docs/` },
          { name: title, url: htmlUrl },
        ]),
      ],
      body,
    }),
  )
  write(`docs/docs/${page.slug}.md`, mdForSite)
  return { page, title, description, lastmod, mdForSite }
}

function buildIndex(built: Built[]): void {
  const items = built
    .map(
      (b) =>
        `  <li><a href="/docs/${b.page.slug}/" hreflang="${b.page.lang}">${escapeHtml(b.title)}</a>${
          b.page.lang === "en" ? `<span class="tag">${UI["pt-BR"].english}</span>` : ""
        }<p>${escapeHtml(b.description)}</p></li>`,
    )
    .join("\n")
  const description =
    "Documentação do p-x402: início rápido, referência do protocolo x402 com Pix, arquitetura, facilitator, crédito pré-pago, SDK Python e guia para agentes de IA."
  write(
    "docs/docs/index.html",
    shell({
      lang: "pt-BR",
      title: "Documentação · p-x402",
      description,
      canonical: `${SITE}/docs/`,
      ld: [
        {
          "@context": "https://schema.org",
          "@type": "CollectionPage",
          name: "Documentação do p-x402",
          description,
          url: `${SITE}/docs/`,
          inLanguage: "pt-BR",
          isPartOf: { "@id": `${SITE}/#website` },
          hasPart: built.map((b) => ({
            "@type": "TechArticle",
            headline: b.title,
            url: `${SITE}/docs/${b.page.slug}/`,
          })),
        },
        breadcrumbs([
          { name: "p-x402", url: `${SITE}/` },
          { name: UI["pt-BR"].docs, url: `${SITE}/docs/` },
        ]),
      ],
      body: `<p class="crumbs"><a href="/">Início</a> / Documentação</p>
<p class="agents">Para agentes de IA: o índice de tudo está em <a href="/llms.txt">/llms.txt</a> e o texto completo em <a href="/llms-full.txt">/llms-full.txt</a>.</p>
<article>
<h1>Documentação</h1>
<p>O p-x402 implementa o protocolo x402 v2 com o Pix: uma API responde <code>402 Payment Required</code> com uma cobrança Pix, o cliente paga, repete o pedido e recebe <code>200</code> com o recurso e um recibo. Cada documento também existe em Markdown: troque a barra final por <code>.md</code>.</p>
<ul class="index">
${items}
</ul>
</article>`,
    }),
  )
}

function buildLlms(built: Built[]): void {
  let llms = read("llms.txt")
  for (const b of built) {
    llms = llms.split(`${REPO_BLOB}${b.page.src})`).join(`${SITE}/docs/${b.page.slug}.md)`)
  }
  const base = /Base URL for every link: \S+/
  if (!base.test(llms)) throw new Error('llms.txt lost its "Base URL for every link" sentence')
  llms = llms.replace(
    base,
    `Links ending in .md are on ${SITE}; drop the .md for the HTML page (${SITE}/docs/protocolo/). Every published document in one file: ${SITE}/llms-full.txt. Other links point at the GitHub repository.`,
  )
  write("docs/llms.txt", llms)

  const intro = read("llms.txt").split("\n\n").slice(0, 2).join("\n\n")
  const docs = built
    .map(
      (b) =>
        `---\n\nSource: ${SITE}/docs/${b.page.slug}/ (language: ${b.page.lang})\n\n${b.mdForSite.trim()}\n`,
    )
    .join("\n")
  write(
    "docs/llms-full.txt",
    `${intro}\n\nThis file holds every document published on ${SITE}/docs/.\n\n${docs}`,
  )
}

function buildSitemap(built: Built[]): void {
  const hasEn = existsSync(join(ROOT, "docs/en/index.html"))
  const alt = hasEn
    ? `
    <xhtml:link rel="alternate" hreflang="pt-BR" href="${SITE}/"/>
    <xhtml:link rel="alternate" hreflang="en" href="${SITE}/en/"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE}/"/>`
    : ""
  const urls = [
    `  <url>\n    <loc>${SITE}/</loc>\n    <lastmod>${lastModified("docs/index.html")}</lastmod>${alt}\n  </url>`,
  ]
  if (hasEn) {
    urls.push(
      `  <url>\n    <loc>${SITE}/en/</loc>\n    <lastmod>${lastModified("docs/en/index.html")}</lastmod>${alt}\n  </url>`,
    )
  }
  const newest =
    built
      .map((b) => b.lastmod)
      .sort()
      .at(-1) ?? today
  urls.push(`  <url>\n    <loc>${SITE}/docs/</loc>\n    <lastmod>${newest}</lastmod>\n  </url>`)
  for (const b of built) {
    urls.push(
      `  <url>\n    <loc>${SITE}/docs/${b.page.slug}/</loc>\n    <lastmod>${b.lastmod}</lastmod>\n  </url>`,
    )
  }
  write(
    "docs/sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urls.join("\n")}
</urlset>
`,
  )
}

const built = PAGES.map(buildPage)
buildIndex(built)
buildLlms(built)
buildSitemap(built)
flush()
console.log(`site: ${built.length} documents, llms.txt, llms-full.txt, sitemap.xml`)
