export interface HardcodedString {
  /** Absolute path to the file */
  file: string;
  /** 0-based line number */
  line: number;
  /** 0-based column where the string literal starts */
  column: number;
  /** The string content (without quotes) */
  text: string;
  /** The full source line for context */
  lineContent: string;
}

export interface FileScanResult {
  /** Absolute path to the scanned file */
  file: string;
  /** All hardcoded strings found in this file */
  strings: HardcodedString[];
}

export interface ScanSummary {
  results: FileScanResult[];
  totalFiles: number;
  totalStrings: number;
  scannedAt: Date;
}
