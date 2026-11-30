"""Экспорт резюме в .docx на стандартной библиотеке.

Word-документ — это ZIP с XML (OOXML). Собираем его вручную, без
python-docx: на Render не нужны зависимости, а внутри файла остаётся
настоящий текст, который читают ATS, hh.ru и рекрутёры.

Точка входа: build_docx(resume: dict, accent: str = "") -> bytes
"""

from __future__ import annotations

import io
import re
import zipfile
from typing import Any

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

RU_MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь",
             "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"]

MAX_ITEMS = 20          # больше 20 блоков опыта/образования в резюме не бывает
MAX_TEXT = 2000         # символов в одном поле
MAX_SKILLS = 80


# --------------------------------------------------------------------------
# нормализация входных данных
# --------------------------------------------------------------------------
def _text(value: Any, limit: int = MAX_TEXT) -> str:
    """Строка без управляющих символов, обрезанная по длине."""
    if value is None:
        return ""
    s = str(value).replace("\r\n", "\n").replace("\r", "\n")
    # в XML 1.0 запрещены управляющие символы кроме \t и \n
    s = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", s)
    return s.strip()[:limit]


def _list(value: Any) -> list:
    return value if isinstance(value, list) else []


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _ru_month(iso: str) -> str:
    """'2021-03' → 'Март 2021'."""
    s = _text(iso, 32)
    m = re.match(r"^(\d{4})-(\d{2})$", s)
    if not m:
        return s
    idx = int(m.group(2)) - 1
    if not 0 <= idx < 12:
        return s
    name = RU_MONTHS[idx]
    return name[:1].upper() + name[1:] + " " + m.group(1)


def _period(start: str, end: str, current: bool) -> str:
    a = _ru_month(start)
    b = "настоящее время" if current else _ru_month(end)
    if a and b:
        return f"{a} — {b}"
    return a or b


def normalize(raw: Any) -> dict:
    """Приводим присланный с фронта JSON к предсказуемой структуре."""
    d = _dict(raw)
    exp = []
    for item in _list(d.get("exp"))[:MAX_ITEMS]:
        e = _dict(item)
        exp.append({
            "position": _text(e.get("position"), 200),
            "company": _text(e.get("company"), 200),
            "start": _text(e.get("start"), 32),
            "end": _text(e.get("end"), 32),
            "current": bool(e.get("current")),
            "duties": _text(e.get("duties"), 4000),
        })
    edu = []
    for item in _list(d.get("edu"))[:MAX_ITEMS]:
        e = _dict(item)
        edu.append({
            "school": _text(e.get("school"), 200),
            "specialty": _text(e.get("specialty"), 200),
            "start": _text(e.get("start"), 32),
            "end": _text(e.get("end"), 32),
        })
    langs = []
    for item in _list(d.get("langs"))[:MAX_ITEMS]:
        l = _dict(item)
        if _text(l.get("lang"), 60):
            langs.append({"lang": _text(l.get("lang"), 60), "level": _text(l.get("level"), 60)})
    skills = []
    for s in _list(d.get("skills"))[:MAX_SKILLS]:
        t = _text(s, 60)
        if t:
            skills.append(t)
    return {
        "fio": _text(d.get("fio"), 200),
        "position": _text(d.get("position"), 200),
        "city": _text(d.get("city"), 120),
        "phone": _text(d.get("phone"), 60),
        "email": _text(d.get("email"), 120),
        "telegram": _text(d.get("telegram"), 120),
        "about": _text(d.get("about"), 3000),
        "exp": exp,
        "edu": edu,
        "langs": langs,
        "skills": skills,
        "extra": _text(d.get("extra"), 2000),
    }


# --------------------------------------------------------------------------
# OOXML-примитивы
# --------------------------------------------------------------------------
def _esc(s: str) -> str:
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
             .replace('"', "&quot;"))


def _run(text: str, *, bold: bool = False, size: int = 21, color: str = "",
         caps: bool = False, italic: bool = False, spacing: int = 0) -> str:
    """Один текстовый фрагмент. size — в полупунктах (21 = 10.5 pt)."""
    props = []
    if bold:
        props.append("<w:b/><w:bCs/>")
    if italic:
        props.append("<w:i/>")
    if caps:
        props.append("<w:caps/>")
    if color:
        props.append(f'<w:color w:val="{color}"/>')
    if spacing:
        props.append(f'<w:spacing w:val="{spacing}"/>')
    props.append(f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>')
    return (f'<w:r><w:rPr>{"".join(props)}</w:rPr>'
            f'<w:t xml:space="preserve">{_esc(text)}</w:t></w:r>')


def _para(runs: str, *, align: str = "", before: int = 0, after: int = 60,
          line: int = 0, border: str = "", indent: str = "",
          keep_next: bool = False, tabs: bool = False) -> str:
    props = []
    if keep_next:
        props.append("<w:keepNext/>")
    if tabs:
        # правый край строки: A4 (11906) минус поля (2×1134)
        props.append('<w:tabs><w:tab w:val="right" w:pos="9638"/></w:tabs>')
    if border:
        props.append(
            '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="2" '
            f'w:color="{border}"/></w:pBdr>'
        )
    if indent:
        props.append(f'<w:ind {indent}/>')
    props.append(f'<w:spacing w:before="{before}" w:after="{after}"'
                 + (f' w:line="{line}" w:lineRule="auto"' if line else "") + "/>")
    if align:
        props.append(f'<w:jc w:val="{align}"/>')
    return f'<w:p><w:pPr>{"".join(props)}</w:pPr>{runs}</w:p>'


def _tab() -> str:
    return "<w:r><w:tab/></w:r>"


def _section(title: str, accent: str) -> str:
    return _para(
        _run(title.upper(), bold=True, size=21, color=accent, caps=True, spacing=20),
        before=260, after=90, border="DCE8E1", keep_next=True,
    )


def _bullets(text: str, *, color: str = "") -> str:
    """Многострочное поле (обязанности) — по пункту на строку."""
    out = []
    for line in [x.strip(" •·—–-\t") for x in text.split("\n")]:
        if not line:
            continue
        out.append(_para(
            _run("•  ", color=color) + _run(line, size=21),
            after=40, line=276, indent='w:left="284" w:hanging="284"',
        ))
    return "".join(out)


# --------------------------------------------------------------------------
# документ
# --------------------------------------------------------------------------
def _document_xml(r: dict, accent: str) -> str:
    ink = "1F2B26"
    muted = "5B6B63"
    parts: list[str] = []

    # Шапка
    if r["fio"]:
        parts.append(_para(_run(r["fio"], bold=True, size=48, color=accent, spacing=-6),
                           after=40, line=240))
    if r["position"]:
        parts.append(_para(_run(r["position"], size=24, color="3B4A44"), after=60))

    contacts = [x for x in (r["city"], r["phone"], r["email"], r["telegram"]) if x]
    if contacts:
        runs = _run("  ·  ".join(contacts), size=19, color=muted)
        parts.append(_para(runs, after=40, border="DCE8E1"))

    # О себе
    if r["about"]:
        parts.append(_section("О себе", accent))
        for line in r["about"].split("\n"):
            if line.strip():
                parts.append(_para(_run(line.strip(), size=21, color=ink), after=40, line=276))

    # Опыт
    exp = [e for e in r["exp"] if e["position"] or e["company"] or e["duties"]]
    if exp:
        parts.append(_section("Опыт работы", accent))
        for e in exp:
            head = _run(e["position"] or "—", bold=True, size=22, color=ink)
            if e["company"]:
                head += _run("  ·  ", size=22, color=muted) + _run(e["company"], size=22, color=ink)
            period = _period(e["start"], e["end"], e["current"])
            if period:
                head += _run(" ", size=19, color=muted) + _tab() + _run(period, size=19, color=muted)
            parts.append(_para(head, after=60, tabs=True, keep_next=True))
            if e["duties"]:
                parts.append(_bullets(e["duties"], color=muted))

    # Образование
    edu = [x for x in r["edu"] if x["school"] or x["specialty"]]
    if edu:
        parts.append(_section("Образование", accent))
        for e in edu:
            head = _run(e["school"] or "—", bold=True, size=22, color=ink)
            period = _period(e["start"], e["end"], False)
            if period:
                head += _run(" ", size=19, color=muted) + _tab() + _run(period, size=19, color=muted)
            parts.append(_para(head, after=30, tabs=True, keep_next=bool(e["specialty"])))
            if e["specialty"]:
                parts.append(_para(_run(e["specialty"], size=21, color=muted), after=90))

    # Навыки
    if r["skills"]:
        parts.append(_section("Навыки", accent))
        parts.append(_para(_run("  ·  ".join(r["skills"]), size=21, color=ink),
                           after=60, line=276))

    # Языки
    if r["langs"]:
        parts.append(_section("Языки", accent))
        for l in r["langs"]:
            line = l["lang"] + (f" — {l['level']}" if l["level"] else "")
            parts.append(_para(_run("•  ", color=muted) + _run(line, size=21, color=ink),
                               after=40, indent='w:left="284" w:hanging="284"'))

    # Дополнительно
    if r["extra"]:
        parts.append(_section("Дополнительно", accent))
        parts.append(_bullets(r["extra"], color=muted))

    sect = ('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
            '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"'
            ' w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>')

    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:document xmlns:w="{W_NS}"><w:body>'
            + "".join(parts) + sect + "</w:body></w:document>")


def _styles_xml() -> str:
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:styles xmlns:w="{W_NS}">'
            '<w:docDefaults><w:rPrDefault><w:rPr>'
            '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>'
            '<w:sz w:val="21"/><w:szCs w:val="21"/>'
            '<w:lang w:val="ru-RU" w:eastAsia="ru-RU" w:bidi="ar-SA"/>'
            '</w:rPr></w:rPrDefault>'
            '<w:pPrDefault><w:pPr><w:spacing w:after="60" w:line="264" w:lineRule="auto"/>'
            '</w:pPr></w:pPrDefault></w:docDefaults>'
            '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
            '<w:name w:val="Normal"/><w:qFormat/></w:style>'
            '</w:styles>')


def _content_types_xml() -> str:
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
            '</Types>')


def _root_rels_xml() -> str:
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
            '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
            '</Relationships>')


def _doc_rels_xml() -> str:
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
            '</Relationships>')


def _core_xml(title: str) -> str:
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties'
            ' xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
            ' xmlns:dc="http://purl.org/dc/elements/1.1/"'
            ' xmlns:dcterms="http://purl.org/dc/terms/"'
            ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            f'<dc:title>{_esc(title)}</dc:title>'
            '<dc:creator>Резюмио</dc:creator>'
            '<cp:lastModifiedBy>Резюмио</cp:lastModifiedBy>'
            '</cp:coreProperties>')


def _app_xml() -> str:
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"'
            ' xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
            '<Application>Резюмио</Application></Properties>')


def clean_hex(value: str, default: str = "1F6F4A") -> str:
    """'#1f6f4a' → '1F6F4A'; мусор → default."""
    m = re.fullmatch(r"#?([0-9a-fA-F]{6})", (value or "").strip())
    return m.group(1).upper() if m else default


def build_docx(raw: Any, accent: str = "") -> bytes:
    """Собрать .docx и вернуть байты файла."""
    resume = normalize(raw)
    colour = clean_hex(accent)
    title = "Резюме" + (f" — {resume['fio']}" if resume["fio"] else "")

    parts = {
        "[Content_Types].xml": _content_types_xml(),
        "_rels/.rels": _root_rels_xml(),
        "word/document.xml": _document_xml(resume, colour),
        "word/styles.xml": _styles_xml(),
        "word/_rels/document.xml.rels": _doc_rels_xml(),
        "docProps/core.xml": _core_xml(title),
        "docProps/app.xml": _app_xml(),
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in parts.items():
            z.writestr(name, data.encode("utf-8"))
    return buf.getvalue()


def safe_filename(resume_fio: str) -> str:
    """Имя файла для Content-Disposition: без запрещённых символов."""
    base = re.sub(r"[\\/:*?\"<>|\r\n\t]+", "_", (resume_fio or "").strip()).strip("_ ")
    base = re.sub(r"\s+", "_", base)[:80]
    return f"Резюме_{base}.docx" if base else "Резюме.docx"
