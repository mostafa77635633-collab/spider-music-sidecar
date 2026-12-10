
import os, subprocess, glob, json, re, unicodedata, urllib.request

token = os.environ["BOT_TOKEN"]
query = (os.environ.get("QUERY") or "").strip()
chat = (os.environ.get("CHAT_ID") or "").strip()
if not chat or not re.fullmatch(r"-?\d{3,20}", chat):
    print("ERROR: no valid chat_id in the request payload, nothing was sent", flush=True)
    raise SystemExit(1)

TASHKEEL = re.compile(r"[\u0617-\u061A\u064B-\u0652\u0670\u06D6-\u06ED]")
STOP = {"اغنية","أغنية","اغنيه","أغنيه","اغاني","أغاني","remix","ريمكس","حصري","جديد",
        "song","songs","official","audio","كلمات","مهرجان","نسخة","original"}

def norm(s):
    s = unicodedata.normalize("NFKC", s or "")
    s = TASHKEEL.sub("", s)
    s = re.sub(r"[أإآٱ]", "ا", s)
    s = s.replace("ة", "ه").replace("ى", "ي").replace("ؤ", "و").replace("ئ", "ي")
    s = re.sub(r"[^\w\s\u0600-\u06FF]", " ", s, flags=re.UNICODE)
    return re.sub(r"\s+", " ", s).strip().lower()

def tokens(q):
    return [w for w in norm(q).split() if len(w) >= 3 and w not in STOP]

def matches(q, title):
    toks = tokens(q)
    if not toks:
        return False
    nt = norm(title)
    return all(t in nt for t in toks)

def send_text(text):
    data = json.dumps({"chat_id": chat, "text": text}).encode()
    req = urllib.request.Request("https://api.telegram.org/bot%s/sendMessage" % token,
                                 data=data, headers={"Content-Type": "application/json"})
    urllib.request.urlopen(req, timeout=30).read()

REPLY = (os.environ.get("REPLY_TO") or "").strip()

def send_media(method, fieldname, path, ctype, extra=None):
    b = "----spiderboundary"
    parts = []
    def field(n, v):
        parts.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n" % (b, n, v)).encode())
    field("chat_id", chat)
    if REPLY and re.fullmatch(r"\d{1,15}", REPLY):
        field("reply_parameters", json.dumps({"message_id": int(REPLY)}))
    for k, v in (extra or {}).items():
        field(k, v)
    head = ("--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\nContent-Type: %s\r\n\r\n"
            % (b, fieldname, os.path.basename(path), ctype)).encode()
    body = b"".join(parts) + head + open(path, "rb").read() + ("\r\n--%s--\r\n" % b).encode()
    req = urllib.request.Request("https://api.telegram.org/bot%s/%s" % (token, method),
                                 data=body, headers={"Content-Type": "multipart/form-data; boundary=%s" % b})
    print(urllib.request.urlopen(req, timeout=300).read().decode()[:200], flush=True)

def ffmpeg_convert(src, fmt):
    if fmt == "audio":
        out = "conv.mp3"
        subprocess.run(["ffmpeg", "-y", "-i", src, "-vn", "-b:a", "128k", out], capture_output=True, timeout=600)
        if os.path.exists(out) and os.path.getsize(out) > 1000:
            send_media("sendAudio", "audio", out, "audio/mpeg", {"caption": "تم التحويل"})
            return True
    if fmt == "voice":
        out = "conv.ogg"
        subprocess.run(["ffmpeg", "-y", "-i", src, "-vn", "-c:a", "libopus", "-b:a", "64k", out], capture_output=True, timeout=600)
        if os.path.exists(out) and os.path.getsize(out) > 1000:
            send_media("sendVoice", "voice", out, "audio/ogg")
            return True
    out = "conv.mp4"
    subprocess.run(["ffmpeg", "-y", "-i", src, "-an", "-vf", "scale=480:-2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", out], capture_output=True, timeout=900)
    if os.path.exists(out) and os.path.getsize(out) > 1000:
        send_media("sendAnimation", "animation", out, "video/mp4")
        return True
    return False

MODE = (os.environ.get("MODE") or "song").strip()
FMT = (os.environ.get("FORMAT") or "").strip()
FILE_ID = (os.environ.get("FILE_ID") or "").strip()

def send_audio(path, title, performer):
    b = "----spiderboundary"
    ctype = "audio/mp4" if path.endswith((".m4a", ".mp4")) else ("audio/webm" if path.endswith(".webm") else "audio/mpeg")
    parts = []
    def field(n, v):
        parts.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n" % (b, n, v)).encode())
    field("chat_id", chat); field("title", title[:60]); field("performer", (performer or "SoundCloud")[:60]); field("caption", "🎵 @Spider1rbot")
    head = ("--%s\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"%s\"\r\nContent-Type: %s\r\n\r\n"
            % (b, os.path.basename(path), ctype)).encode()
    body = b"".join(parts) + head + open(path, "rb").read() + ("\r\n--%s--\r\n" % b).encode()
    req = urllib.request.Request("https://api.telegram.org/bot%s/sendAudio" % token,
                                 data=body, headers={"Content-Type": "multipart/form-data; boundary=%s" % b})
    print(urllib.request.urlopen(req, timeout=180).read().decode()[:200])

YTDLP = os.environ.get("YTDLP", "./yt-dlp")

def is_url(q):
    return bool(re.match(r"^https?://", q, re.I))

def direct(u):
    for f in glob.glob("out.*"):
        os.remove(f)
    d = subprocess.run([YTDLP, "--no-warnings", "--no-playlist", "-f", "bestaudio/best", "-N", "8",
                        "--max-filesize", "45m", "-o", "out.%(ext)s", u],
                       capture_output=True, text=True, timeout=300)
    fs = [f for f in glob.glob("out.*") if os.path.getsize(f) > 50000]
    if not fs:
        print("direct failed:", (d.stderr or "")[:600], flush=True)
        return None
    return max(fs, key=os.path.getsize)

if MODE == "convert":
    src = None
    try:
        if FILE_ID:
            info = json.loads(urllib.request.urlopen(
                "https://api.telegram.org/bot%s/getFile?file_id=%s" % (token, FILE_ID), timeout=30).read())
            fp = (info.get("result") or {}).get("file_path")
            if fp:
                urllib.request.urlretrieve("https://api.telegram.org/file/bot%s/%s" % (token, fp), "in.bin")
                if os.path.getsize("in.bin") > 1000:
                    src = "in.bin"
        elif is_url(query):
            for f in glob.glob("in.*"):
                os.remove(f)
            subprocess.run([YTDLP, "--no-warnings", "--no-playlist", "-f", "best", "-o", "in.%(ext)s", query],
                           capture_output=True, text=True, timeout=300)
            fs = [f for f in glob.glob("in.*") if os.path.getsize(f) > 1000]
            if fs:
                src = max(fs, key=os.path.getsize)
    except Exception as e:
        print("download failed:", str(e)[:300], flush=True)
    if not src:
        send_text("مقدرتش أنزل الملف، جرب تاني.")
        raise SystemExit(0)
    ok = ffmpeg_convert(src, FMT)
    if not ok:
        send_text("التحويل فشل، جرب صيغة تانية.")
    raise SystemExit(0)

if is_url(query):
    p = direct(query)
    if not p:
        send_text("مقدرتش أنزّل الرابط ده. جرب رابط تاني.")
        raise SystemExit(0)
    print("direct url ok:", query, "|", p, flush=True)
    send_audio(p, "🎧", "")
    raise SystemExit(0)

s = subprocess.run([YTDLP, "--no-warnings", "-J", "--flat-playlist", "scsearch8:%s" % query],
                   capture_output=True, text=True, timeout=90)
entries = []
if s.returncode == 0:
    try:
        entries = json.loads(s.stdout).get("entries") or []
    except Exception:
        entries = []

freq = {}
for e in entries:
    for w in set(norm(e.get("title") or "").split()):
        freq[w] = freq.get(w, 0) + 1

cands = []
for i, e in enumerate(entries):
    title = e.get("title") or ""
    dur = e.get("duration") or 0
    if not matches(query, title) or not (60 <= dur <= 540):
        continue
    views = e.get("view_count") or 0
    artist = sum(freq.get(w, 0) for w in set(norm(title).split()) if freq.get(w, 0) >= 2)
    cands.append({"e": e, "title": title, "views": views, "artist": artist})

if not cands:
    send_text("مش لاقي «%s» على ساوند كلاود." % query)
    raise SystemExit(0)

cands.sort(key=lambda c: -c["views"])
top = cands[0]
if len(cands) > 1 and top["views"] > 0 and cands[1]["views"] >= top["views"] * 0.8:
    tied = [c for c in cands if c["views"] >= top["views"] * 0.8]
    tied.sort(key=lambda c: (-c["artist"], -c["views"]))
    top = tied[0]

pick = top["e"]
url = pick.get("url") or pick.get("webpage_url")
for f in glob.glob("out.*"):
    os.remove(f)
d = subprocess.run([YTDLP, "--no-warnings", "--no-playlist", "-f", "bestaudio", "-N", "8",
                    "--max-filesize", "45m", "-o", "out.%(ext)s", url],
                   capture_output=True, text=True, timeout=300)
files = [f for f in glob.glob("out.*") if os.path.getsize(f) > 100000]
if not files:
    send_text("مش لاقي «%s» على ساوند كلاود." % query)
    raise SystemExit(0)
path = max(files, key=os.path.getsize)
print("pick:", top["title"], "| file:", path, os.path.getsize(path))
send_audio(path, top["title"], pick.get("uploader") or "")