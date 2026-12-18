---
name: seo-geo
description: "Traditional SEO toolkit: keyword research, schema, meta tags, technical audit, and Google/Bing visibility. GEO moved to geo-citation-loop. Use when doing technical SEO work."
---

# SEO Toolkit (GEO moved)

Traditional SEO for websites: keywords, schema, meta tags, audit, indexing. For GEO strategy, use `geo-citation-loop`.

## Quick Reference

**GEO moved:** strategy, evidence and content templates now live in `geo-citation-loop`. 30-second version: conclusion-first +18.8%; retrieval explains 32% vs page 2.8%; third-party mentions 80.9% vs self-promo 19.1%.

## Workflow

### Step 1: Website Audit

Get the target URL and analyze current SEO status.

**Basic SEO Audit (Free):**
```bash
python3 scripts/seo_audit.py "https://example.com"
```
**Use this for**: Quick technical SEO check (title, meta, H1, robots, sitemap, load time). No API needed.

---

**Check Meta Tags:**
```bash
curl -sL "https://example.com" | grep -E "<title>|<meta name=\"description\"|<meta property=\"og:|application/ld\+json" | head -20
```

**Use this for**: Quick check of essential meta tags and schema markup on any webpage.

---

**Check robots.txt:**
```bash
curl -s "https://example.com/robots.txt"
```

**Use this for**: Verify which bots are allowed/blocked. Critical for ensuring AI search engines can crawl your site.

---

**Check sitemap:**
```bash
curl -s "https://example.com/sitemap.xml" | head -50
```

**Use this for**: Verify sitemap structure and ensure all important pages are included for search engine discovery.

**Verify AI Bot Access:**
```
# These bots should be allowed in robots.txt:
- Googlebot (Google)
- Bingbot (Bing/Copilot)
- PerplexityBot (Perplexity)
- ChatGPT-User (ChatGPT with browsing)
- ClaudeBot / anthropic-ai (Claude)
- GPTBot (OpenAI)
```

### Step 2: Keyword Research

Use **WebSearch** to research target keywords:

```
WebSearch: "{keyword} keyword difficulty site:ahrefs.com OR site:semrush.com"
WebSearch: "{keyword} search volume 2026"
WebSearch: "site:{competitor.com} {keyword}"
```

**Analyze:**
- Search volume and difficulty
- Competitor keyword strategies
- Long-tail keyword opportunities
- International keyword conflicts (e.g., "OPC" = industrial automation in English markets)

### Step 3: AI Search（GEO 策略见 `geo-citation-loop`）

**GEO 策略已拆分。** 唯一入口是工作区技能 `geo-citation-loop`（证据台账：`references/evidence.md`）。本 skill 只保留传统 SEO 执行；GEO 的方法、内容模板、合规与测量都在那边。

30 秒版：

| 结论 | 证据 | 判决 |
|---|---|---|
| 结论前置 + 分层要点 | 中文受控 +18.79%（《软件学报》2026，4 平台） | ✅ 唯一强结构证据 |
| 榜单页被引最多 | Wix/Peec 105.7 万引用：21.9%；商业意图 40.9% | ✅ 相关，非因果 |
| 被检索到最重要 | 76.1% 被引页在 Google 前 10；检索 32% vs 页面 2.8% | ✅ 第一杠杆 |
| 第三方 > 自证 | 自证榜单 19.1%，第三方 80.9% | ✅ 强 |

> 对比表受控 -1.4%（不显著）；FAQ 同站 -1.9%、schema 无效。别把结构当引用开关。

**FAQPage JSON-LD（可选，只为一致性，不是 GEO 杠杆）**：Google 2026-05-07 已停用 rich result。
```json
{
  "@context": "https://schema.org",
  "@type": "FAQPage",
  "mainEntity": [{
    "@type": "Question",
    "name": "What is [topic]?",
    "acceptedAnswer": {
      "@type": "Answer",
      "text": "According to [source], [answer with statistics]."
    }
  }]
}
```

**Optimize Content Structure:**
- Use "answer-first" format (direct answer at top)
- Clear H1 > H2 > H3 hierarchy
- Bullet points and numbered lists
- Tables for comparison data
- Short paragraphs (2-3 sentences max)

### Step 4: Traditional SEO Optimization

**Meta Tags Template:**
```html
<title>{Primary Keyword} - {Brand} | {Secondary Keyword}</title>
<meta name="description" content="{Compelling description with keyword, 150-160 chars}">
<meta name="keywords" content="{keyword1}, {keyword2}, {keyword3}">

<!-- Open Graph -->
<meta property="og:title" content="{Title}">
<meta property="og:description" content="{Description}">
<meta property="og:image" content="{Image URL 1200x630}">
<meta property="og:url" content="{Canonical URL}">
<meta property="og:type" content="website">

<!-- Twitter Cards -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{Title}">
<meta name="twitter:description" content="{Description}">
<meta name="twitter:image" content="{Image URL}">
```

**JSON-LD Schema** (see [references/schema-templates.md](./references/schema-templates.md)):
- WebPage / Article for content pages
- FAQPage for FAQ sections
- Product for product pages
- Organization for about pages
- SoftwareApplication for tools/apps

**Check Content:**
- [ ] H1 contains primary keyword
- [ ] Images have descriptive alt text
- [ ] Internal links to related content
- [ ] External links have `rel="noopener noreferrer"`
- [ ] Content is mobile-friendly
- [ ] Page loads in < 3 seconds

### Step 5: Validate & Monitor

**Schema Validation:**
```bash
# Open Google Rich Results Test
open "https://search.google.com/test/rich-results?url={encoded_url}"

# Open Schema.org Validator
open "https://validator.schema.org/?url={encoded_url}"
```

**Check Indexing Status:**
```bash
# Google (use Search Console API or manual check)
open "https://www.google.com/search?q=site:{domain}"

# Bing
open "https://www.bing.com/search?q=site:{domain}"
```

**Generate Report:**
```markdown
## SEO Optimization Report

### Current Status
- Meta Tags: ✅/❌
- Schema Markup: ✅/❌
- Mobile Friendly: ✅/❌
- Page Speed: X seconds
- Indexed & ranking for target query: ✅/❌

### Recommendations
1. [Priority 1 action]
2. [Priority 2 action]
3. [Priority 3 action]

### AI Search Notes（完整见 `geo-citation-loop`）
- [ ] Answer-first structure（中文受控 +18.8%）
- [ ] Target page indexed and ranking（第一杠杆）
- [ ] Third-party mentions（比自证更有效）
```

## Platform-Specific Optimization

AI 平台（ChatGPT / Perplexity / Google AI Overview / Copilot / Claude）的引用偏好与证据强度，统一见工作区技能 `geo-citation-loop` 的 `references/engines.md` 与 `evidence.md`。本 skill 不再维护第二份，避免两处数字冲突。

传统索引要求（Bingbot/Googlebot 抓取、sitemap、IndexNow、真 404）按 `seo-serp-geo-verify` 执行。

## Skill Dependencies

This skill works best with:
- **twitter skill** - Search SEO experts for latest tips
- **reddit skill** - Search r/SEO, r/bigseo for discussions
- **WebSearch** - Keyword research and competitor analysis

## References

- [references/platform-algorithms.md](./references/platform-algorithms.md) - Detailed ranking factors for each platform
- [references/geo-research.md](./references/geo-research.md) - GEO 30-second summary（完整策略见 `geo-citation-loop`）
- [references/schema-templates.md](./references/schema-templates.md) - JSON-LD templates
- [references/seo-checklist.md](./references/seo-checklist.md) - Complete SEO audit checklist
- [references/tools-and-apis.md](./references/tools-and-apis.md) - Tools and API reference
- [examples/opc-skills-case-study.md](./examples/opc-skills-case-study.md) - Real-world optimization example

## Scripts and additional references

- `references/google-docs-summary.md` — condensed Google Search docs
- `scripts/autocomplete_ideas.py` — keyword autocomplete ideas
- `scripts/backlinks.py` — backlink overview
- `scripts/competitor_gap.py` — competitor keyword gap
- `scripts/credential.py` — DataForSEO credential setup
- `scripts/dataforseo_api.py` — DataForSEO API client
- `scripts/domain_overview.py` — domain traffic overview
- `scripts/keyword_research.py` — keyword research
- `scripts/related_keywords.py` — related keyword lookup
- `scripts/seo_audit.py` — technical SEO audit
- `scripts/serp_analysis.py` — SERP analysis
- `scripts/test_scripts_syntax.py` — syntax smoke test
