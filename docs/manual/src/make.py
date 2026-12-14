# -*- coding: utf-8 -*-
"""Build the Daftar 2 user manual (Arabic + English) as print-ready HTML/PDF."""
import os, re, sys, html, json, subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
ROOT = os.environ.get("DAFTAR2_SRC", os.path.join(REPO, "app", "src"))
SCHEMA = os.path.join(ROOT, "schema.js")
EVID = os.environ.get("DAFTAR2_EVID", os.path.join(REPO, "docs", "evidence", "auth002"))
OUT = os.environ.get("DAFTAR2_MANUAL_OUT", os.path.join(REPO, "docs", "manual"))
os.makedirs(OUT, exist_ok=True)

# --------------------------------------------------------------------------
# 1. Schema parsing  (entities + groups)
# --------------------------------------------------------------------------
src = open(SCHEMA, encoding="utf-8").read()

groups = []
for m in re.finditer(r"\{\s*id:\s*'([^']*)',\s*ar:\s*'([^']*)',\s*en:\s*'([^']*)'", src):
    groups.append({"id": m.group(1), "ar": m.group(2), "en": m.group(3)})

# entity blocks start with "key: 'x'" at two-space indent inside the entities array
head, _, body = src.partition("export const entities")
blocks = re.split(r"\n  \{\n", body)
entities = []
for b in blocks[1:]:
    def g(pat, d=""):
        m = re.search(pat, b, re.S)
        return m.group(1) if m else d
    e = {
        "key": g(r"key:\s*'([^']*)'"),
        "path": g(r"path:\s*'([^']*)'"),
        "ar": g(r"\bar:\s*'([^']*)'"),
        "en": g(r"\ben:\s*'([^']*)'"),
        "group": g(r"group:\s*'([^']*)'"),
        "desc": g(r"desc:\s*'([^']*)'"),
        "descEn": g(r"descEn:\s*'([^']*)'"),
        "fields": [],
        "fieldsEn": [],
    }
    if not e["key"]:
        continue
    for fm in re.finditer(r"(?:text|money|date|number|select|textarea)\(\s*'[^']*',\s*'([^']*)',\s*'([^']*)'", b):
        if fm.group(1) not in e["fields"]:
            e["fields"].append(fm.group(1))
            e["fieldsEn"].append(fm.group(2))
    for fm in re.finditer(r"\{\s*k:\s*'[^']*',\s*ar:\s*'([^']*)',\s*en:\s*'([^']*)'", b):
        if fm.group(1) not in e["fields"]:
            e["fields"].append(fm.group(1))
            e["fieldsEn"].append(fm.group(2))
    entities.append(e)

gorder = {g["id"]: i for i, g in enumerate(groups)}
entities.sort(key=lambda e: (gorder.get(e["group"], 99), e["key"]))

# --------------------------------------------------------------------------
# 2. Images
# --------------------------------------------------------------------------
IMGS = {
    "signup_ar": ("02-signup-ar.png", "Arabic"),
    "plan_ar": ("05-signup-step3-plan.png", "Arabic"),
    "dash_ar": ("08-dashboard-ar.png", "Arabic"),
    "signup_en": ("12-signup-en-step1.png", "English"),
    "plan_en": ("05-signup-step3-plan.png", "Arabic"),
    "dash_en": ("09-dashboard-en.png", "English"),
}
for k, (f, _l) in IMGS.items():
    assert os.path.exists(os.path.join(EVID, f)), f

def img_html(key, caption, outdir_name):
    f, _l = IMGS[key]
    return ('<figure class="fig"><img src="%s/%s" alt="%s"><figcaption>%s</figcaption></figure>'
            % (outdir_name, f, html.escape(caption[:80]), caption))

# --------------------------------------------------------------------------
# 3. CSS
# --------------------------------------------------------------------------
CSS = r"""
@page { size: A4; margin: 18mm 16mm 20mm 16mm; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  margin: 0; color: #16302b; background: #fff;
  font: 11.4pt/1.72 -apple-system, "SF Arabic", "Geeza Pro", "Noto Naskh Arabic",
        "Segoe UI", "Helvetica Neue", Arial, sans-serif;
}
.sheet { max-width: 190mm; margin: 0 auto; padding: 0; }
[dir="rtl"] body { line-height: 1.95; }

/* ---------- cover ---------- */
.cover { min-height: 245mm; display: flex; flex-direction: column; justify-content: space-between;
         padding: 6mm 0 4mm; page-break-after: always; }
.cover .top { border-bottom: 2.5pt solid #0f6b5c; padding-bottom: 8mm; }
.brand { font-size: 30pt; font-weight: 800; letter-spacing: -0.5pt; color: #0f6b5c; }
.brandsub { font-size: 9pt; letter-spacing: 3.4pt; color: #7b8f8a; margin-top: 2mm; text-transform: uppercase; }
.kick { display: inline-block; margin-top: 14mm; font-size: 9pt; letter-spacing: 2.6pt;
        text-transform: uppercase; color: #a9713f; }
h1.title { font-size: 40pt; line-height: 1.06; margin: 3mm 0 0; letter-spacing: -1.2pt; }
.lead { font-size: 13.5pt; color: #415852; max-width: 140mm; line-height: 1.6; margin-top: 6mm; }
.badges { display: flex; flex-wrap: wrap; gap: 2.4mm; margin-top: 7mm; }
.badge { border: 0.6pt solid #cfdad6; border-radius: 999px; padding: 1.4mm 3.6mm;
         font-size: 8.6pt; color: #38554e; }
.cover .bot { border-top: 0.6pt solid #dbe4e1; padding-top: 5mm; font-size: 9pt; color: #74898a; }
.cover .bot .ver { color: #16302b; font-weight: 650; }

/* ---------- toc ---------- */
.toc { page-break-after: always; }
.toc h2 { font-size: 15pt; margin: 0 0 5mm; letter-spacing: -0.2pt; }
.toc ol { list-style: none; margin: 0; padding: 0; }
.toc li { display: flex; align-items: baseline; gap: 2mm; padding: 1.1mm 0;
          border-bottom: 0.4pt dotted #dfe7e4; }
.toc .n { color: #0f6b5c; font-weight: 700; min-width: 8mm; }
.toc .t { font-weight: 600; }
.toc .s { color: #7b8f8a; font-size: 9.4pt; }
.toc .fill { flex: 1; }

/* ---------- sections ---------- */
section.chap { page-break-before: always; }
section.chap > header { margin: 0 0 6mm; padding-bottom: 3mm; border-bottom: 2pt solid #0f6b5c; }
.chap .num { font-size: 8.6pt; letter-spacing: 2.4pt; color: #a9713f; text-transform: uppercase; }
.chap h2 { font-size: 22pt; line-height: 1.15; margin: 1.5mm 0 1mm; letter-spacing: -0.5pt; color: #10312c; }
.chap .sub { color: #6b8280; font-size: 10.6pt; }
h3 { font-size: 13.2pt; margin: 7mm 0 2mm; color: #0f6b5c; letter-spacing: -0.2pt; }
h4 { font-size: 11.4pt; margin: 5mm 0 1.5mm; }
p { margin: 0 0 3mm; }
strong, b { font-weight: 700; color: #0d2b26; }
ul { margin: 0 0 3.5mm; padding-inline-start: 5.5mm; }
li { margin-bottom: 1.6mm; }
code { font: 10pt/1.5 ui-monospace, "SF Mono", Menlo, monospace; background: #f2f6f5;
       border: 0.4pt solid #e2eae8; border-radius: 2pt; padding: 0.2mm 1.2mm; }
.kbd { display: inline-block; font: 9.2pt/1.4 ui-monospace, "SF Mono", Menlo, monospace;
       border: 0.5pt solid #c6d3cf; border-bottom-width: 1.6pt; border-radius: 3pt;
       padding: 0.3mm 1.6mm; background: #f7faf9; }
.small { font-size: 8.8pt; color: #7b8f8a; }

/* ---------- steps ---------- */
ol.steps { counter-reset: s; list-style: none; margin: 0 0 4mm; padding: 0; }
ol.steps > li { counter-increment: s; position: relative; padding-inline-start: 9mm;
                margin-bottom: 2.6mm; }
ol.steps > li::before { content: counter(s); position: absolute; inset-inline-start: 0; top: 0.2mm;
  width: 6mm; height: 6mm; border-radius: 50%; background: #0f6b5c; color: #fff;
  font-size: 8.6pt; font-weight: 700; display: flex; align-items: center; justify-content: center; }

/* ---------- tables ---------- */
table { width: 100%; border-collapse: collapse; margin: 1mm 0 4.5mm; font-size: 10pt; }
thead th { background: #eef4f2; text-align: start; font-weight: 700; color: #0d3a33;
           border-bottom: 1.2pt solid #b9cdc7; padding: 2.2mm 2.6mm; }
tbody td { padding: 2mm 2.6mm; border-bottom: 0.4pt solid #e4ecea; vertical-align: top; }
tbody tr:nth-child(even) td { background: #fafcfb; }
table.tight { font-size: 9.4pt; }
table.tight td, table.tight th { padding: 1.6mm 2.2mm; }
thead { display: table-header-group; }
tr { page-break-inside: avoid; }

/* ---------- callouts ---------- */
.box { border-inline-start: 3pt solid #0f6b5c; background: #f4f8f7; border-radius: 2pt;
       padding: 3.2mm 4mm; margin: 3mm 0 4.5mm; page-break-inside: avoid; }
.box .bt { font-weight: 750; font-size: 9.6pt; letter-spacing: 0.2pt; margin-bottom: 1.2mm;
           text-transform: none; color: #0f6b5c; }
.box.note { border-inline-start-color: #4a7ba7; background: #f4f7fb; }
.box.note .bt { color: #31597d; }
.box.tip { border-inline-start-color: #6a8c3f; background: #f6f9f1; }
.box.tip .bt { color: #4f6b2c; }
.box.warn { border-inline-start-color: #b2512f; background: #fdf5f2; }
.box.warn .bt { color: #9a4326; }

/* ---------- figures ---------- */
figure.fig { margin: 4mm 0 5mm; page-break-inside: avoid; }
figure.fig img { width: 100%; border: 0.5pt solid #d8e2df; border-radius: 3pt; display: block; }
figure.fig figcaption { font-size: 9pt; color: #6b8280; margin-top: 2mm; line-height: 1.5; }

/* ---------- key/value lists ---------- */
dl.plain { margin: 0 0 4mm; }
dl.plain dt { font-weight: 700; color: #0d2b26; margin-top: 2.4mm; }
dl.plain dd { margin: 0.4mm 0 0; color: #3d554f; }

/* ---------- appendix ---------- */
.apx h3 { font-size: 12pt; margin: 6mm 0 1.5mm; }
.apx .meta { font-size: 9.2pt; color: #7b8f8a; margin-bottom: 1mm; }

/* ---------- checklist ---------- */
ul.check { list-style: none; padding-inline-start: 0; }
ul.check li { padding-inline-start: 7mm; position: relative; }
ul.check li::before { content: "\2713"; position: absolute; inset-inline-start: 0; color: #0f6b5c;
                      font-weight: 700; }

/* ---------- footer ---------- */
.end { margin-top: 10mm; padding-top: 4mm; border-top: 0.6pt solid #dbe4e1;
       font-size: 8.8pt; color: #7b8f8a; text-align: center; }
"""

# --------------------------------------------------------------------------
# 4. Block renderer
# --------------------------------------------------------------------------
UNKNOWN = set()

def blocks_html(blocks, lang, outdir_name):
    o = []
    for b in blocks:
        t = b[0]
        if t == "p":
            o.append("<p>%s</p>" % b[1])
        elif t == "lead":
            o.append('<p class="lead">%s</p>' % b[1])
        elif t == "h3":
            o.append("<h3>%s</h3>" % b[1])
        elif t == "h4":
            o.append("<h4>%s</h4>" % b[1])
        elif t == "ul":
            o.append("<ul>%s</ul>" % "".join("<li>%s</li>" % x for x in b[1]))
        elif t == "check":
            o.append('<ul class="check">%s</ul>' % "".join("<li>%s</li>" % x for x in b[1]))
        elif t == "plain":
            o.append('<dl class="plain">%s</dl>' % "".join(
                "<dt>%s</dt><dd>%s</dd>" % (k, v) for k, v in b[1]))
        elif t == "steps":
            o.append('<ol class="steps">%s</ol>' % "".join("<li>%s</li>" % x for x in b[1]))
        elif t == "table":
            heads, rows = b[1], b[2]
            cls = ' class="tight"' if len(b) > 3 and b[3] == "tight" else ""
            th = "".join("<th>%s</th>" % h for h in heads)
            trs = "".join("<tr>%s</tr>" % "".join("<td>%s</td>" % c for c in r) for r in rows)
            o.append("<table%s><thead><tr>%s</tr></thead><tbody>%s</tbody></table>" % (cls, th, trs))
        elif t == "box":
            kind, title, text = b[1], b[2], b[3]
            o.append('<div class="box %s"><div class="bt">%s</div>%s</div>' % (kind, title, text))
        elif t == "img":
            o.append(img_html(b[1], b[2], outdir_name))
        elif t == "raw":
            o.append(b[1])
        else:
            UNKNOWN.add(t)
    return "\n".join(o)

# --------------------------------------------------------------------------
# 5. Appendix
# --------------------------------------------------------------------------
def appendix_html(lang):
    is_ar = lang == "ar"
    o = ['<div class="apx">']
    n = 0
    for g in groups:
        rows = [e for e in entities if e["group"] == g["id"]]
        if not rows:
            continue
        name = g["ar"] if is_ar else g["en"]
        o.append("<h3>%s</h3>" % name)
        o.append('<table class="tight"><thead><tr><th>%s</th><th>%s</th></tr></thead><tbody>'
                 % ("الشاشة" if is_ar else "Screen",
                    "الحقول الأساسية في شاشة الإنشاء" if is_ar else "Main fields on the create screen"))
        for e in rows:
            n += 1
            nm = e["ar"] if is_ar else e["en"]
            if not nm:
                nm = e["key"]
            d = e["desc"] if is_ar else e["descEn"]
            nmhtml = "<strong>%s</strong>" % nm
            if d:
                nmhtml += ' <span class="small">&mdash; %s</span>' % d
            fields = "، ".join(e["fields"]) if is_ar else ", ".join(e.get("fieldsEn") or e["fields"])
            o.append("<tr><td>%s</td><td>%s</td></tr>" % (nmhtml, fields or "&mdash;"))
        o.append("</tbody></table>")
    o.append("</div>")
    return "\n".join(o), n

# --------------------------------------------------------------------------
# 6. Document
# --------------------------------------------------------------------------
def render(doc, outdir):
    is_ar = doc.get("lang") == "ar"
    d = doc.get("dir", "ltr")
    apx, n_ent = appendix_html(doc.get("lang"))
    parts = []
    parts.append('<!doctype html><html lang="%s" dir="%s"><head><meta charset="utf-8">' % (doc["lang"], d))
    parts.append('<title>%s &mdash; %s</title>' % (doc["brand"], doc["title"]))
    parts.append('<meta name="viewport" content="width=device-width,initial-scale=1">')
    parts.append("<style>%s</style></head><body><div class=\"sheet\">" % CSS)

    # cover
    parts.append('<div class="cover"><div class="top">')
    parts.append('<div class="brand">%s</div><div class="brandsub">%s</div>' % (doc["brand"], doc["brandsub"]))
    parts.append('<div class="kick">%s</div>' % doc["kick"])
    parts.append('<h1 class="title">%s</h1>' % doc["title"])
    parts.append('<p class="lead">%s</p>' % doc["lead"])
    parts.append('<div class="badges">%s</div>' % "".join('<span class="badge">%s</span>' % x for x in doc["badges"]))
    parts.append('</div><div class="bot"><div class="ver">%s</div><div>%s</div></div></div>' % (doc["ver"], doc["date"]))

    # toc
    parts.append('<div class="toc"><h2>%s</h2><ol>' % doc["toctitle"])
    for s in doc["sections"]:
        parts.append('<li><span class="n">%s</span><span class="t">%s</span>'
                     '<span class="fill"></span><span class="s">%s</span></li>'
                     % (s[1], s[2], s[3]))
    parts.append("</ol></div>")

    # sections
    for s in doc["sections"]:
        parts.append('<section class="chap">')
        label = ("الفصل" if is_ar else "Chapter")
        if s[0] == "appendix":
            label = ("ملحق" if is_ar else "Appendix")
        parts.append('<header><div class="num">%s %s</div><h2>%s</h2><div class="sub">%s</div></header>'
                     % (label, s[1], s[2], s[3]))
        body = blocks_html(s[4], doc["lang"], outdir)
        body = body.replace("{{APPENDIX}}", apx).replace("{{ENT}}", str(n_ent))
        parts.append(body)
        if s[0] == doc["sections"][-1][0]:
            parts.append('<div class="end">%s</div>' % doc["foot"])
        parts.append("</section>")

    parts.append("</div></body></html>")
    return "\n".join(parts), n_ent

def build_all():
    import content_ar, content_en
    res = {}
    for name, doc in (("ar", content_ar.AR), ("en", content_en.EN)):
        outdir = "%s-assets" % name
        os.makedirs(os.path.join(OUT, outdir), exist_ok=True)
        for f, _l in IMGS.values():
            dst = os.path.join(OUT, outdir, f)
            if not os.path.exists(dst):
                with open(os.path.join(EVID, f), "rb") as fi, open(dst, "wb") as fo:
                    fo.write(fi.read())
        h, n = render(doc, outdir)
        p = os.path.join(OUT, "daftar2-manual-%s.html" % name)
        open(p, "w", encoding="utf-8").write(h)
        res[name] = {"file": p, "bytes": len(h.encode()), "entities": n, "sections": len(doc["sections"])}

    # index
    idx = """<!doctype html><html><head><meta charset="utf-8"><title>Daftar 2 &mdash; Manual</title>
<style>body{font:16px -apple-system,Segoe UI,Arial;margin:60px auto;max-width:620px;color:#16302b}
a{display:block;padding:18px 22px;margin:10px 0;border:1px solid #cfdad6;border-radius:10px;
text-decoration:none;color:#0f6b5c;font-weight:600}a span{display:block;color:#7b8f8a;font-weight:400;font-size:13px;margin-top:4px}</style>
</head><body><h1>Daftar 2 &mdash; User Manual</h1>
<p style="color:#6b8280">Version 1.0.0 &middot; Arabic and English &middot; print-ready</p>
<a href="daftar2-manual-ar.html">&#1575;&#1604;&#1593;&#1585;&#1576;&#1610;&#1577; &mdash; Arabic manual<span dir="rtl">&#1583;&#1604;&#1610;&#1604; &#1575;&#1604;&#1605;&#1587;&#1578;&#1582;&#1583;&#1605; &#1575;&#1604;&#1603;&#1575;&#1605;&#1604;</span></a>
<a href="daftar2-manual-en.html">English &mdash; English manual<span>The complete user manual</span></a>
</body></html>"""
    open(os.path.join(OUT, "index.html"), "w", encoding="utf-8").write(idx)
    res["entities_total"] = len(entities)
    res["groups"] = len(groups)
    res["unknown_blocks"] = sorted(UNKNOWN)
    return res

if __name__ == "__main__":
    print(json.dumps(build_all(), ensure_ascii=False, indent=1))
