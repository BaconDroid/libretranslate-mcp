/**
 * Shared types: the LibreTranslate client contract and the MCP tool-result
 * shapes. Kept out of the service and tool files so the two layers can depend
 * on the same declarations without importing each other.
 */

export type TranslateFormat = "text" | "html";

export interface LibreTranslateClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
}

export interface TranslateRequest {
  q: string | string[];
  source: string;
  target: string;
  format: TranslateFormat;
  alternatives: number;
}

/** One language guess. `confidence` is absent when upstream did not report one. */
export interface DetectedLanguage {
  language: string;
  confidence: number | undefined;
}

/** Normalised view of LibreTranslate's `alternatives` field. */
export interface AlternativesResult {
  present: boolean;
  values: string[];
  confidences: (number | undefined)[];
  unusable: boolean;
}

export interface TranslateResult {
  translatedText: string;
  detectedLanguage: DetectedLanguage | undefined;
  alternatives: AlternativesResult;
  raw: unknown;
}

export interface DetectResult {
  detections: DetectedLanguage[];
  unreadable: number;
  raw: unknown;
}

export interface LanguageEntry {
  code: string;
  name: string;
  targets: string[];
}

export interface LanguagesResult {
  languages: LanguageEntry[];
  skipped: number;
  raw: unknown;
}
