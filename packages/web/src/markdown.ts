import DOMPurify from "dompurify";
import { marked } from "marked";

marked.setOptions({ breaks: true, gfm: true });

/** Render model output as sanitized markdown (bold, lists, code, headings). */
export const md = (text: string): string =>
  DOMPurify.sanitize(marked.parse(text, { async: false }), { USE_PROFILES: { html: true } });
