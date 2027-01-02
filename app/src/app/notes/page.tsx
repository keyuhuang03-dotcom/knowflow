"use client";

import { useEffect, useRef, useState } from "react";
import MathText from "@/components/wrong-questions/MathText";
import { hasInlineNoteImage } from "@/lib/note-body";

type Note = { id: string; kind: "note"; title: string | null; body: string; attachmentIds: string[]; revision: number };
type LegacyNote = { id: string; title: string; content: string };
type Subject = { subjectId: string; displayName: string };
type Draft = { note: Note | null; key: string; title: string; body: string; images: { id: string; name: string }[] };

const emptyDraft = (): Draft => ({ note: null, key: crypto.randomUUID(), title: "", body: "", images: [] });
const imagePath = (id: string) => "/api/v1/attachments/" + encodeURIComponent(id) + "/content";
const legacyImage = /!\[[^\]\n]*\]\((\/uploads\/[^\s)]+)\)/g;

async function read<T>(response: Response): Promise<T> {
  const envelope = await response.json().catch(() => null);
  if (!response.ok) throw Error(envelope?.error?.message ?? envelope?.error?.code ?? "请求失败，请重试。");
  return envelope?.data ?? envelope;
}

function NoteBody({ body }: { body: string }) {
  // Keep display math together when separating Markdown blocks.
  return <div className="space-y-1">{body.split(/(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\])/).flatMap((part, index) =>
    index % 2 ? [part] : part.split("\n"),
  ).map((line, index) => {
    if (!line.trim()) return <br key={index} />;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    const value = heading?.[2] ?? bullet?.[1] ?? line;
    return <div key={index} className={heading ? "font-semibold" : undefined}>{bullet ? "• " : ""}
      {value.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) =>
        part.startsWith("**") ? <strong key={i}><MathText inline>{part.slice(2, -2)}</MathText></strong> :
        part.startsWith("`") ? <code key={i}>{part.slice(1, -1)}</code> : <MathText key={i} inline>{part}</MathText>)}
    </div>;
  })}</div>;
}

export default function NotesPage() {
  const [owner, setOwner] = useState("");
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [subject, setSubject] = useState("");
  const [canonical, setCanonical] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [legacy, setLegacy] = useState<LegacyNote[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const intent = useRef(false);
  const saveIntent = useRef<{ body: string; key: string } | null>(null);
  const writeHeaders = { "X-Expected-User-Id": owner };

  useEffect(() => {
    let current = true;
    async function open() {
      try {
        const session = await fetch("/api/v1/auth/session", { cache: "no-store" });
        if (session.status === 401) {
          // Legacy notes have no transferable user ownership. Only the original
          // legacy auth guard may read them, and this page keeps them read-only.
          const previous = await fetch("/api/notes", { cache: "no-store" });
          if (previous.ok && current) setLegacy(await read<LegacyNote[]>(previous));
          if (current) setError("登录账号后可在笔记中心新建和编辑。历史笔记在原登录方式下可只读查看。");
          return;
        }
        const member = await read<{ user: { id: string } }>(session);
        const scope = await read<{ subjects: Subject[]; current: string | null }>(
          await fetch("/api/v1/knowledge/my-subjects", { cache: "no-store" }),
        );
        if (!current) return;
        setOwner(member.user.id);
        setSubjects(scope.subjects);
        setSubject(scope.current ?? scope.subjects[0]?.subjectId ?? "");
      } catch (failure) {
        if (current) setError(String(failure));
      } finally {
        if (current) setLoading(false);
      }
    }
    void open();
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (!subject || !owner) return;
    let current = true;
    async function select() {
      try {
        const graph = await fetch("/api/v1/knowledge?subjectId=" + encodeURIComponent(subject), { cache: "no-store" });
        if (![200, 404, 409].includes(graph.status)) await read(graph);
        const id = graph.ok ? (await read<{ subjectRef?: { w3SubjectId: string } }>(graph)).subjectRef?.w3SubjectId ?? subject : subject;
        const list = await read<{ assets: Note[] }>(await fetch("/api/v1/assets?subjectId=" + encodeURIComponent(id), { cache: "no-store" }));
        if (current) {
          setCanonical(id);
          setNotes(list.assets.filter(note => note.kind === "note"));
        }
      } catch (failure) {
        if (current) setError(String(failure));
      }
    }
    void select();
    return () => { current = false; };
  }, [subject, owner]);

  function edit(note?: Note) {
    setError("");
    saveIntent.current = null;
    setDraft(note ? { note, key: crypto.randomUUID(), title: note.title ?? "", body: note.body,
      images: note.attachmentIds.map((id, index) => ({ id, name: "图片 " + (index + 1) })) } : emptyDraft());
  }

  async function upload(files: File[]) {
    if (!draft || intent.current || !files.length) return;
    if (draft.images.length + files.length > 6) { setError("最多六张图片。"); return; }
    intent.current = true;
    setBusy(true);
    setError("");
    try {
      for (const file of files) {
        const form = new FormData();
        form.set("file", file);
        const uploaded = await read<{ attachmentId: string }>(await fetch("/api/v1/attachments", {
          method: "POST", headers: { ...writeHeaders, "Idempotency-Key": crypto.randomUUID() }, body: form,
        }));
        setDraft(value => value && ({ ...value, images: [...value.images, { id: uploaded.attachmentId, name: file.name }] }));
      }
    } catch (failure) { setError(String(failure)); }
    finally { intent.current = false; setBusy(false); }
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || intent.current) return;
    if (hasInlineNoteImage(draft.body)) {
      setError("正文不能包含内嵌图片。请通过有序附件添加图片。已有内嵌图片的历史笔记保留原文，只读展示。");
      return;
    }
    if (!draft.body.trim() && !draft.images.length) { setError("请填写正文或添加图片。"); return; }
    const body = JSON.stringify({ title: draft.title.trim() || null, body: draft.body, attachmentIds: draft.images.map(image => image.id),
      ...(draft.note ? { expectedRevision: draft.note.revision } : { subjectId: canonical }) });
    if (!draft.note && saveIntent.current && saveIntent.current.body !== body) {
      setError("上次创建结果未确认。请先用原内容重试，或关闭后刷新笔记列表。");
      return;
    }
    if (!draft.note) saveIntent.current = { body, key: draft.key };
    intent.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await fetch("/api/v1/assets/notes" + (draft.note ? "/" + encodeURIComponent(draft.note.id) : ""), {
        method: draft.note ? "PATCH" : "POST",
        headers: { ...writeHeaders, "Content-Type": "application/json", ...(draft.note ? {} : { "Idempotency-Key": draft.key }) },
        body,
      });
      // A definite rejection can be edited, while network/server ambiguity
      // must retry the same payload to avoid creating a second note.
      if ([400, 401, 403, 404, 413, 415, 422].includes(result.status)) saveIntent.current = null;
      const note = await read<Note>(result);
      setNotes(values => [note, ...values.filter(value => value.id !== note.id)]);
      setDraft(null);
    } catch (failure) {
      setError(String(failure));
    } finally { intent.current = false; setBusy(false); }
  }

  async function remove(note: Note) {
    if (intent.current || !window.confirm("确定移除此笔记？历史版本会保留。")) return;
    intent.current = true;
    setBusy(true);
    setError("");
    try {
      await read(await fetch("/api/v1/assets/notes/" + encodeURIComponent(note.id), {
        method: "DELETE", headers: { ...writeHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: note.revision }),
      }));
      setNotes(values => values.filter(value => value.id !== note.id));
      setDraft(null);
    } catch (failure) { setError(String(failure)); }
    finally { intent.current = false; setBusy(false); }
  }

  async function logout() {
    if (intent.current) return;
    intent.current = true;
    setBusy(true);
    try {
      const result = await fetch("/api/v1/auth/session", { method: "DELETE", headers: writeHeaders });
      if (!result.ok && result.status !== 401) throw new Error("退出失败，请重试。");
      window.location.assign("/login?mode=account-notes");
    } catch (failure) {
      setError(String(failure));
      intent.current = false;
      setBusy(false);
    }
  }

  return <div className="max-w-3xl mx-auto space-y-4">
    <header className="flex flex-wrap gap-3 items-center">
      <h1 className="text-xl font-semibold">笔记中心</h1>
      {subjects.length > 0 && <label>学科 <select value={subject} disabled={busy || !!draft} onChange={event => {
        setCanonical(""); setNotes([]); setError(""); setSubject(event.target.value);
      }}>{subjects.map(item => <option key={item.subjectId} value={item.subjectId}>{item.displayName}</option>)}</select></label>}
      <button className="btn btn-primary" disabled={!canonical || busy || !!draft} onClick={() => edit()}>新建笔记</button>
      {owner ? <button type="button" disabled={busy} onClick={() => void logout()}>退出笔记账号</button> :
        <a href="/login?mode=account-notes">登录笔记账号</a>}
    </header>
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">加载中…</p>}
    {!loading && canonical && !notes.length && !draft && <p>暂无笔记</p>}
    {draft && <form className="card p-4 space-y-3" onSubmit={save}>
      <label className="block">标题 <input className="w-full" value={draft.title} maxLength={180} disabled={busy}
        onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
      <label className="block">正文 <textarea className="w-full" rows={8} value={draft.body} disabled={busy}
        placeholder="支持 Markdown 和数学公式。图片请在下方添加。"
        onChange={event => setDraft({ ...draft, body: event.target.value })} /></label>
      <label className="block">有序图片（{draft.images.length}/6） <input type="file" accept="image/png,image/jpeg,image/webp" multiple
        disabled={busy || draft.images.length >= 6} onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void upload(files);
        }} /></label>
      {draft.images.length > 0 && <ol className="space-y-2">{draft.images.map((image, index) => <li key={image.id}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="max-h-40 object-contain" src={imagePath(image.id)} alt={image.name} loading="lazy" />
        <button type="button" disabled={busy} onClick={() => setDraft({ ...draft,
          images: draft.images.filter((_, i) => i !== index) })}>移除第 {index + 1} 张图片</button>
      </li>)}</ol>}
      <div className="flex flex-wrap gap-3">
        <button className="btn btn-primary" disabled={busy}>保存笔记</button>
        <button type="button" disabled={busy} onClick={() => setDraft(null)}>取消</button>
        {draft.note && <button type="button" disabled={busy} onClick={() => void remove(draft.note!)}>移除笔记</button>}
      </div>
    </form>}
    {notes.map(note => <article key={note.id} className="card p-4 space-y-2">
      <h2 className="font-semibold">{note.title || "未命名笔记"}</h2>
      {note.body && <NoteBody body={note.body} />}
      {note.attachmentIds.map((id, index) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img key={id} className="max-h-80 object-contain" src={imagePath(id)} alt={"笔记图片 " + (index + 1)} loading="lazy" />
      ))}
      {hasInlineNoteImage(note.body) ? <p>含历史内嵌图片，保留原文。请勿覆盖此笔记。</p> :
        <button type="button" disabled={busy || !!draft} onClick={() => edit(note)}>编辑笔记</button>}
    </article>)}
    {legacy.length > 0 && <section className="space-y-3"><h2 className="font-semibold">历史笔记（只读）</h2>
      {legacy.map(note => <article className="card p-4" key={note.id}>
        <h3 className="font-semibold">{note.title}</h3>
        <NoteBody body={note.content.replace(legacyImage, "")} />
        {Array.from(note.content.matchAll(legacyImage), (match, index) => (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={index} className="max-h-80 object-contain" src={match[1]} alt={"历史笔记图片 " + (index + 1)} loading="lazy" />
        ))}
      </article>)}
    </section>}
  </div>;
}
