/**
 * 设置 → 提示词 →「全局记忆文件」：各 CLI 每次会话开始都会读的用户级指令文件
 * （Claude Code `CLAUDE.md`、Codex `AGENTS.md`、OpenCode `AGENTS.md`）。
 *
 * 列表只读元数据（路径、是否存在、大小、修改时间）；点「编辑」/「创建」才读内容。
 * 编辑器沿用文件编辑器的 CodeMirror（Markdown 语法高亮）。保存时后端比对打开时的
 * 内容哈希：文件在打开后被别的程序改过就先提示，用户选「重新载入」或「仍然覆盖」；
 * 第一次改写某个文件前后端会备份原文件，写入是原子替换。Web 访问端不提供（命令只在
 * 桌面端注册）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import CodeMirror from "@uiw/react-codemirror";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { SettingsCard, SettingsSectionLabel } from "@/components/application/settings/settings-rows";
import { LocalOnlyNotice } from "@/components/application/settings/local-only-notice";
import { Button } from "@/components/base/buttons/button";
import { CenteredSpinner } from "@/components/base/empty-state";
import { ConfirmDialog, ModalShell } from "@/components/dialogs";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import { ipc } from "@/lib/ipc";
import { isWeb } from "@/lib/transport";
import { Badge, ROW } from "../CliChannelRow";
import {
  memoryFilesApi,
  MemoryFileError,
  type MemoryFileContent,
  type MemoryFileEngine,
  type MemoryFileInfo,
} from "./memory-files-api";

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** CodeMirror 跟随应用的深浅色（与文件编辑器同一判断）。 */
function useIsDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => {
    const observer = new MutationObserver(() =>
      setDark(document.documentElement.classList.contains("dark")),
    );
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

/** 编辑器里一律按 LF 比较：CodeMirror 读入 CRLF 后输出 LF。 */
function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
}

function MemoryFileRow({
  info,
  onEdit,
}: {
  info: MemoryFileInfo;
  onEdit: () => void;
}) {
  const { t, i18n } = useTranslation();
  const timeFormat = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }),
    [i18n.language],
  );
  const engine = CLI_DISPLAY_NAMES[info.engine] ?? info.engine;
  const status = info.exists
    ? [
        info.size !== null ? formatSize(info.size) : null,
        info.modifiedMs !== null
          ? t("memoryFiles.modifiedAt", { time: timeFormat.format(new Date(info.modifiedMs)) })
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : t("memoryFiles.missing");
  return (
    <div className={ROW} data-memory-file={info.engine}>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-2lg bg-background-tertiary-default">
        <EngineIcon engine={info.engine} size={16} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <p className="flex items-center gap-1.5 text-body-regular text-text-primary">
          <span className="truncate">
            {engine} · {fileName(info.path)}
          </span>
          {!info.exists ? <Badge>{t("memoryFiles.missingBadge")}</Badge> : null}
        </p>
        <p className="truncate font-mono text-caption-1-regular text-text-secondary" title={info.path}>
          {info.path}
        </p>
        <p className="text-caption-1-regular text-text-tertiary">{status}</p>
        {info.overriddenBy ? (
          <p className="text-caption-1-regular text-text-warning-primary">
            {t("memoryFiles.overridden", { path: info.overriddenBy })}
          </p>
        ) : null}
        {info.fallback ? (
          <p className="text-caption-1-regular text-text-tertiary">
            {t("memoryFiles.fallback", { engine, path: info.fallback })}
          </p>
        ) : null}
      </div>
      {info.exists ? (
        <Button
          variant="secondary"
          size="small"
          onClick={() => void ipc.revealInFileManager(info.path)}
        >
          {t("memoryFiles.reveal")}
        </Button>
      ) : null}
      <Button
        variant={info.exists ? "secondary" : "primary"}
        size="small"
        aria-label={
          info.exists
            ? t("memoryFiles.editAria", { name: `${engine} · ${fileName(info.path)}` })
            : t("memoryFiles.createAria", { name: `${engine} · ${fileName(info.path)}` })
        }
        onClick={onEdit}
      >
        {info.exists ? t("memoryFiles.edit") : t("memoryFiles.create")}
      </Button>
    </div>
  );
}

export function MemoryFileEditorDialog({
  engine,
  onClose,
  onSaved,
}: {
  engine: MemoryFileEngine;
  onClose: () => void;
  onSaved: (saved: MemoryFileContent) => void;
}) {
  const { t } = useTranslation();
  const dark = useIsDark();
  const [file, setFile] = useState<MemoryFileContent | null>(null);
  const [draft, setDraft] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [langExt, setLangExt] = useState<Extension[]>([]);

  const load = useCallback(async () => {
    setLoadError(null);
    setSaveError(null);
    setConflict(false);
    try {
      const next = await memoryFilesApi.read(engine);
      setFile(next);
      setDraft(next.content);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [engine]);

  useEffect(() => {
    void load();
  }, [load]);

  // Markdown 语法（按需加载，与文件编辑器同一份语言表）。
  useEffect(() => {
    let cancelled = false;
    const desc = LanguageDescription.matchFilename(languages, "AGENTS.md");
    void desc?.load().then((ext) => {
      if (!cancelled) setLangExt([ext]);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const extensions = useMemo(() => [...langExt, EditorView.lineWrapping], [langExt]);

  const dirty = file !== null && !sameText(draft, file.content);
  const requestClose = () => {
    if (dirty) setConfirmDiscard(true);
    else onClose();
  };

  const save = async (force: boolean) => {
    if (!file) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await memoryFilesApi.write({
        engine,
        content: draft,
        expectedVersion: file.version,
        force,
        lineEnding: file.lineEnding,
        bom: file.bom,
      });
      onSaved(saved);
      onClose();
    } catch (error) {
      if (error instanceof MemoryFileError && error.code === "conflict") {
        setConflict(true);
      } else {
        setSaveError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setSaving(false);
    }
  };

  const engineName = CLI_DISPLAY_NAMES[engine] ?? engine;
  const title = file
    ? `${engineName} · ${fileName(file.info.path)}`
    : t("memoryFiles.editorTitle", { engine: engineName });
  return (
    <ModalShell
      onClose={requestClose}
      label={title}
      className="flex h-[80vh] w-[760px] max-w-[94vw] flex-col"
      dialogClassName="flex min-h-0 flex-1 flex-col gap-2"
    >
      <div className="flex shrink-0 flex-col gap-0.5">
        <h3 className="truncate text-title-3-medium text-text-primary">{title}</h3>
        {file ? (
          <p className="truncate font-mono text-caption-1-regular text-text-tertiary" title={file.info.path}>
            {file.info.path}
          </p>
        ) : null}
      </div>
      {file && !file.info.exists ? (
        <p className="shrink-0 text-caption-1-regular text-text-secondary">
          {t("memoryFiles.createHint")}
        </p>
      ) : null}
      {loadError ? (
        <div className="flex shrink-0 flex-col items-start gap-2">
          <p role="alert" className="text-body-2-regular text-text-error-primary">
            {loadError}
          </p>
          <Button variant="secondary" size="small" onClick={() => void load()}>
            {t("memoryFiles.reload")}
          </Button>
        </div>
      ) : null}
      {conflict ? (
        <div
          role="alert"
          className="flex shrink-0 flex-col gap-2 rounded-2lg border border-border-error-default px-3 py-2"
        >
          <p className="text-body-2-regular text-text-error-primary">{t("memoryFiles.conflict")}</p>
          <div className="flex gap-2">
            <Button variant="secondary" size="small" disabled={saving} onClick={() => void load()}>
              {t("memoryFiles.reloadDiscard")}
            </Button>
            <Button variant="danger" size="small" disabled={saving} onClick={() => void save(true)}>
              {t("memoryFiles.overwrite")}
            </Button>
          </div>
        </div>
      ) : null}
      {saveError ? (
        <p role="alert" className="shrink-0 text-body-2-regular text-text-error-primary">
          {saveError}
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-hidden rounded-2lg border border-separator-border">
        {file ? (
          <CodeMirror
            className="min-h-0 flex-1 overflow-hidden [&_.cm-editor]:h-full"
            height="100%"
            value={draft}
            onChange={setDraft}
            extensions={extensions}
            theme={dark ? "dark" : "light"}
            readOnly={saving}
            basicSetup={{ foldGutter: false, highlightActiveLine: true }}
            aria-label={t("memoryFiles.editorAria", { name: title })}
          />
        ) : loadError ? null : (
          <CenteredSpinner />
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2">
        <p className="text-caption-1-regular text-text-tertiary">{t("memoryFiles.saveHint")}</p>
        <div className="flex gap-2">
          <Button variant="secondary" size="small" onClick={requestClose}>
            {t("common.cancel")}
          </Button>
          <Button
            size="small"
            disabled={!file || saving || conflict || (file.info.exists && !dirty)}
            onClick={() => void save(false)}
          >
            {file && !file.info.exists ? t("memoryFiles.createSave") : t("memoryFiles.save")}
          </Button>
        </div>
      </div>
      {confirmDiscard ? (
        <ConfirmDialog
          danger
          message={t("memoryFiles.discardConfirm")}
          confirmLabel={t("memoryFiles.discard")}
          onConfirm={() => {
            setConfirmDiscard(false);
            onClose();
          }}
          onCancel={() => setConfirmDiscard(false)}
        />
      ) : null}
    </ModalShell>
  );
}

export function MemoryFilesPane() {
  const { t } = useTranslation();
  const [files, setFiles] = useState<MemoryFileInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<MemoryFileEngine | null>(null);

  const reload = useCallback(() => {
    memoryFilesApi
      .list()
      .then((next) => {
        setFiles(next);
        setError(null);
      })
      .catch((loadError: unknown) =>
        setError(loadError instanceof Error ? loadError.message : String(loadError)),
      );
  }, []);

  useEffect(() => {
    if (!isWeb) reload();
  }, [reload]);

  if (isWeb) {
    return <LocalOnlyNotice message={t("memoryFiles.desktopOnly")} />;
  }

  return (
    <div className="flex w-full flex-col gap-2">
      <SettingsSectionLabel>
        {t("memoryFiles.title")}
        <span className="ml-2 text-body-2-regular font-normal text-text-tertiary">
          {t("memoryFiles.desc")}
        </span>
      </SettingsSectionLabel>
      {notice ? (
        <p role="status" className="px-3 text-body-2-regular text-state-success-text">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-3 text-body-2-regular text-text-error-primary">
          {error}
        </p>
      ) : null}
      {files === null && !error ? (
        <CenteredSpinner className="py-8" />
      ) : (
        <SettingsCard>
          {(files ?? []).map((info) => (
            <MemoryFileRow
              key={info.engine}
              info={info}
              onEdit={() => {
                setNotice(null);
                setEditing(info.engine);
              }}
            />
          ))}
        </SettingsCard>
      )}
      <p className="px-3 text-caption-1-regular text-text-tertiary">{t("memoryFiles.footnote")}</p>
      {editing ? (
        <MemoryFileEditorDialog
          engine={editing}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setNotice(t("memoryFiles.saved", { path: saved.info.path }));
            reload();
          }}
        />
      ) : null}
    </div>
  );
}
