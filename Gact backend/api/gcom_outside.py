"""Email with people outside GACT, through one shared mailbox (SMTP out, IMAP in).

It is off until GCOM_MAIL_ADDRESS and GCOM_MAIL_PASSWORD are set, and always off with the in-memory database, so
practice runs and tests can neither send a real email nor read a real mailbox. Everything here is blocking: call it in a thread.
"""
import imaplib
import logging
import os
import re
import smtplib
import ssl
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email import message_from_bytes, policy
from email.message import EmailMessage
from email.utils import formataddr, getaddresses, parsedate_to_datetime
from html.parser import HTMLParser
from typing import Optional

from api.gact_db import IN_MEMORY

logger = logging.getLogger(__name__)

ADDRESS = os.getenv("GCOM_MAIL_ADDRESS", "").strip().lower()
# Google shows an app password in four groups; the spaces are not part of it.
PASSWORD = "".join(os.getenv("GCOM_MAIL_PASSWORD", "").split())
SMTP_HOST = os.getenv("GCOM_SMTP_HOST", "smtp.gmail.com")
SMTP_PORT = int(os.getenv("GCOM_SMTP_PORT", "587"))
IMAP_HOST = os.getenv("GCOM_IMAP_HOST", "imap.gmail.com")
TIMEOUT = 20
MAX_FILE = 5 * 1024 * 1024
# Bigger emails are not downloaded; a note about them is shown instead.
MAX_EMAIL = 25 * 1024 * 1024
PER_CHECK = 20


def ready() -> bool:
    return bool(ADDRESS and PASSWORD) and not IN_MEMORY


def _one_line(text: str) -> str:
    return " ".join(text.split())


# ---------- Out ----------
def send(sender: str, to: list[tuple[str, str]], cc: list[tuple[str, str]], outside: list[str], subject: str, body: str,
         files: list[tuple[str, str, bytes]], message_id: str, references: list[str]) -> list[str]:
    """Sends one email to the outside addresses and returns the ones the mail server refused.

    The To and Cc lines show everybody, but only the outside addresses get it here: GACT people have it already.
    """
    msg = EmailMessage(policy=policy.SMTP)
    msg["From"] = formataddr((_one_line(sender), ADDRESS))
    msg["To"] = ", ".join(formataddr((_one_line(n), a)) for n, a in to)
    if cc:
        msg["Cc"] = ", ".join(formataddr((_one_line(n), a)) for n, a in cc)
    msg["Subject"] = _one_line(subject)
    msg["Date"] = datetime.now(timezone.utc)
    msg["Message-ID"] = message_id
    if references:
        msg["In-Reply-To"] = references[-1]
        msg["References"] = " ".join(references)
    msg.set_content(body)
    for name, kind, data in files:
        main, _, sub = kind.partition("/")
        msg.add_attachment(data, maintype=main or "application", subtype=sub or "octet-stream", filename=name)
    context = ssl.create_default_context()
    connection = smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=TIMEOUT, context=context) if SMTP_PORT == 465 else smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=TIMEOUT)
    with connection as server:
        if SMTP_PORT != 465:
            server.starttls(context=context)
        server.login(ADDRESS, PASSWORD)
        return list(server.send_message(msg, from_addr=ADDRESS, to_addrs=outside))


# ---------- In ----------
@dataclass
class Incoming:
    message_id: str
    name: str
    email: str
    to: list[tuple[str, str]]
    cc: list[tuple[str, str]]
    subject: str
    body: str
    at: datetime
    references: list[str]
    files: list[tuple[str, str, bytes]] = field(default_factory=list)


class _Text(HTMLParser):
    """The readable text of an HTML email. Nothing in it is ever shown as HTML."""
    SKIP = {"script", "style", "head", "title"}
    BREAK = {"p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "table", "blockquote"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self.skip = 0
        self.links: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag in self.BREAK:
            self.out.append("\n- " if tag == "li" else "\n")
        elif tag == "a":
            self.links.append(dict(attrs).get("href") or "")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skip = max(0, self.skip - 1)
        elif tag == "a" and self.links:
            href = self.links.pop()
            if href.startswith(("http://", "https://")) and href not in "".join(self.out[-3:]):
                self.out.append(f" ({href})")
        elif tag in ("p", "tr", "h1", "h2", "h3", "h4", "table"):
            self.out.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(re.sub(r"\s+", " ", data))


def html_text(html: str) -> str:
    parser = _Text()
    parser.feed(html)
    parser.close()
    lines = [line.strip() for line in "".join(parser.out).splitlines()]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def _people(msg, header: str) -> list[tuple[str, str]]:
    found = getaddresses([str(v) for v in msg.get_all(header, [])])
    return [(_one_line(n)[:120], a.strip().lower()[:254]) for n, a in found if "@" in a][:50]


def parse(raw: bytes, uid: int, too_big: bool = False) -> Incoming:
    msg = message_from_bytes(raw, policy=policy.default)
    name, address = (_people(msg, "From") or [("", "unknown@unknown.invalid")])[0]
    try:
        at = parsedate_to_datetime(str(msg["Date"]))
        at = at.replace(tzinfo=timezone.utc) if at.tzinfo is None else at.astimezone(timezone.utc)
    except (TypeError, ValueError):
        at = datetime.now(timezone.utc)
    notes, files, body = [], [], ""
    if too_big:
        notes.append("[This email is too big to show here. Open it in the shared mailbox.]")
    else:
        part = msg.get_body(preferencelist=("plain", "html"))
        if part is not None:
            try:
                text = part.get_content()
            except (LookupError, UnicodeError):  # an unknown or wrong character set
                text = (part.get_payload(decode=True) or b"").decode("utf-8", "replace")
            body = html_text(text) if part.get_content_type() == "text/html" else text.replace("\r\n", "\n").strip()
        for item in msg.iter_attachments():
            data = item.get_payload(decode=True) or (item.as_bytes() if item.get_content_type() == "message/rfc822" else b"")
            label = _one_line(item.get_filename() or "attachment")[:150]
            if not data:
                continue
            if len(data) > MAX_FILE or len(files) >= 10:
                notes.append(f"[The file {label} was left out because it is too big. Open it in the shared mailbox.]")
            else:
                files.append((label, item.get_content_type(), data))
    refs = re.findall(r"<[^<>\s]+>", f"{msg.get('References', '')} {msg.get('In-Reply-To', '')}")
    return Incoming(message_id=_one_line(str(msg.get("Message-ID") or f"<uid-{uid}@{ADDRESS or 'gcom'}>"))[:500], name=name or address, email=address, to=_people(msg, "To"), cc=_people(msg, "Cc"),
                    subject=_one_line(str(msg.get("Subject") or ""))[:300], body="\n\n".join([body, *notes]).strip()[:200_000], at=min(at, datetime.now(timezone.utc)),
                    references=list(dict.fromkeys(refs))[-30:], files=files)


def fetch(state: Optional[dict]) -> tuple[int, int, list[tuple[int, bytes, bool]]]:
    """New emails since the last check: (mailbox number, last email number, [(number, content, too big)]).

    The first check only remembers where the mailbox ends, so old emails are not copied into GACT. Emails stay unread in the mailbox.
    """
    with imaplib.IMAP4_SSL(IMAP_HOST, timeout=TIMEOUT, ssl_context=ssl.create_default_context()) as box:
        box.login(ADDRESS, PASSWORD)
        ok, _ = box.select("INBOX", readonly=True)
        if ok != "OK":
            raise imaplib.IMAP4.error("The INBOX could not be opened")
        validity = int(box.response("UIDVALIDITY")[1][0])
        found = box.uid("SEARCH", None, "ALL" if not state else f"UID {state['last_uid'] + 1}:*")[1][0] or b""
        uids = sorted(int(u) for u in found.split())
        if not state or state["validity"] != validity:
            if state:
                logger.warning("gcom.outside.mailbox_replaced: starting again from the newest email")
                uids = sorted(int(u) for u in (box.uid("SEARCH", None, "ALL")[1][0] or b"").split())
            return validity, uids[-1] if uids else 0, []
        mails = []
        for uid in [u for u in uids if u > state["last_uid"]][:PER_CHECK]:
            size = re.search(rb"RFC822\.SIZE (\d+)", b" ".join(x if isinstance(x, bytes) else x[0] for x in box.uid("FETCH", str(uid), "(RFC822.SIZE)")[1] if x))
            big = bool(size) and int(size.group(1)) > MAX_EMAIL
            data = box.uid("FETCH", str(uid), "(BODY.PEEK[HEADER])" if big else "(BODY.PEEK[])")[1]
            raw = next((x[1] for x in data if isinstance(x, tuple)), None)
            if raw is not None:
                mails.append((uid, raw, big))
        return validity, state["last_uid"], mails


# ---------- Checking the setup ----------
def check() -> list[str]:
    """Signs in both ways and says in plain words what works. It sends nothing, reads no email and never shows the password."""
    if not ADDRESS or not PASSWORD:
        return [f"NOT SET UP: {' and '.join(n for n, v in (('GCOM_MAIL_ADDRESS', ADDRESS), ('GCOM_MAIL_PASSWORD', PASSWORD)) if not v)} missing in the .env file."]

    def sending() -> None:
        context = ssl.create_default_context()
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=TIMEOUT, context=context) if SMTP_PORT == 465 else smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=TIMEOUT) as server:
            if SMTP_PORT != 465:
                server.starttls(context=context)
            server.login(ADDRESS, PASSWORD)

    def receiving() -> None:
        with imaplib.IMAP4_SSL(IMAP_HOST, timeout=TIMEOUT, ssl_context=ssl.create_default_context()) as box:
            box.login(ADDRESS, PASSWORD)
            if box.select("INBOX", readonly=True)[0] != "OK":
                raise imaplib.IMAP4.error("The INBOX could not be opened")

    lines = [f"Mailbox: {ADDRESS}"]
    for name, work in (("Sending", sending), ("Receiving", receiving)):
        try:
            work()
            lines.append(f"{name}: OK")
        except (smtplib.SMTPAuthenticationError, imaplib.IMAP4.error):
            lines.append(f"{name}: NOT OK. The mail server refused the address or password. Use an app password, not the normal one, and check that IMAP is allowed.")
        except (OSError, smtplib.SMTPException) as exc:
            lines.append(f"{name}: NOT OK. The mail server could not be reached ({type(exc).__name__}). Check the internet connection and try again.")
    return lines
