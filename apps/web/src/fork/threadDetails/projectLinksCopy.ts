import { useLocale } from "gt-react";

import { getActiveLocale } from "~/i18n/messages";
import type { ProjectQuickOpenLinkValidationError } from "./projectLinks.logic";

type ProjectLinksUiLocale = "en" | "zh";

export function resolveProjectLinksLocale(locale: string | null | undefined): ProjectLinksUiLocale {
  return locale?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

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
  readonly validationError: (reason: ProjectQuickOpenLinkValidationError) => string;
}

const EN_COPY: ProjectLinksCopy = {
  addLink: "Add link",
  targetLabel: "Path or URL",
  targetPlaceholder: "docs/README.md, /port/3000/, or https://…",
  nameLabel: "Label",
  namePlaceholder: "Label (optional)",
  save: "Save",
  saving: "Saving…",
  cancel: "Cancel",
  removeLinkAria: (label) => `Remove ${label}`,
  invalidFile: "Fix .t3/links.json",
  saveFailed: "Could not save .t3/links.json.",
  validationError: (reason) => {
    switch (reason) {
      case "empty_target":
        return "Enter a file path or URL.";
      case "unsafe_scheme":
        return "Only project paths, /paths, or http(s) URLs are allowed.";
      case "invalid_url":
        return "Enter a valid /path or http(s) URL.";
      case "invalid_path":
        return "Use a path inside this project.";
      case "duplicate_target":
        return "This link is already pinned.";
    }
  },
};

const ZH_COPY: ProjectLinksCopy = {
  addLink: "添加链接",
  targetLabel: "路径或网址",
  targetPlaceholder: "docs/README.md、/port/3000/ 或 https://…",
  nameLabel: "名称",
  namePlaceholder: "名称（可选）",
  save: "保存",
  saving: "保存中…",
  cancel: "取消",
  removeLinkAria: (label) => `移除 ${label}`,
  invalidFile: "修复 .t3/links.json",
  saveFailed: "无法保存 .t3/links.json。",
  validationError: (reason) => {
    switch (reason) {
      case "empty_target":
        return "请输入文件路径或网址。";
      case "unsafe_scheme":
        return "仅支持项目路径、/ 开头路径或 http(s) 网址。";
      case "invalid_url":
        return "请输入有效的 / 路径或 http(s) 网址。";
      case "invalid_path":
        return "请使用当前项目内的路径。";
      case "duplicate_target":
        return "该链接已存在。";
    }
  },
};

export function getProjectLinksCopy(locale: string = getActiveLocale()): ProjectLinksCopy {
  return resolveProjectLinksLocale(locale) === "zh" ? ZH_COPY : EN_COPY;
}

export function useProjectLinksCopy(): ProjectLinksCopy {
  const locale = useLocale();
  return getProjectLinksCopy(locale || getActiveLocale());
}
