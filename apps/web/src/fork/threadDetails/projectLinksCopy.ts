import { useLocale } from "gt-react";

import type { ProjectLinkError } from "./projectLinks.logic";

interface ProjectLinksCopy {
  readonly addLink: string;
  readonly targetLabel: string;
  readonly targetPlaceholder: string;
  readonly nameLabel: string;
  readonly namePlaceholder: string;
  readonly save: string;
  readonly saving: string;
  readonly cancel: string;
  readonly removeLinkAria: (label: string) => string;
  readonly invalidFile: string;
  readonly saveFailed: string;
  readonly validationErrors: Readonly<Record<ProjectLinkError, string>>;
}

const EN_COPY: ProjectLinksCopy = {
  addLink: "Add link",
  targetLabel: "Path or URL",
  targetPlaceholder: "File, /path, or https://…",
  nameLabel: "Label",
  namePlaceholder: "Label (optional)",
  save: "Save",
  saving: "Saving…",
  cancel: "Cancel",
  removeLinkAria: (label) => `Remove ${label}`,
  invalidFile: "Fix .t3/links.json",
  saveFailed: "Could not save .t3/links.json.",
  validationErrors: {
    empty_target: "Enter a file path or URL.",
    unsafe_scheme: "Only file paths, /paths, or http(s) URLs are allowed.",
    invalid_url: "Enter a valid /path or http(s) URL.",
    invalid_path: "Enter a valid file path.",
    duplicate_target: "This link is already pinned.",
  },
};

const ZH_COPY: ProjectLinksCopy = {
  addLink: "添加链接",
  targetLabel: "路径或网址",
  targetPlaceholder: "文件路径、/路径 或 https://",
  nameLabel: "名称",
  namePlaceholder: "名称（可选）",
  save: "保存",
  saving: "保存中…",
  cancel: "取消",
  removeLinkAria: (label) => `移除 ${label}`,
  invalidFile: "修复 .t3/links.json",
  saveFailed: "无法保存 .t3/links.json。",
  validationErrors: {
    empty_target: "请输入文件路径或网址。",
    unsafe_scheme: "仅支持文件路径、/ 开头路径或 http(s) 网址。",
    invalid_url: "请输入有效的 / 路径或 http(s) 网址。",
    invalid_path: "请输入有效的文件路径。",
    duplicate_target: "该链接已存在。",
  },
};

export function useProjectLinksCopy(): ProjectLinksCopy {
  return useLocale().toLowerCase().startsWith("zh") ? ZH_COPY : EN_COPY;
}
