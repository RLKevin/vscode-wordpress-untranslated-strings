import * as fs from 'fs';
import * as vscode from 'vscode';
import { FileScanResult, HardcodedString } from './types';

// ---------------------------------------------------------------------------
// WordPress i18n function names
// ---------------------------------------------------------------------------
const I18N_FUNCTIONS = new Set([
  '__',
  '_e',
  '_n',
  '_x',
  '_ex',
  '_nx',
  '_n_noop',
  '_nx_noop',
  'esc_html__',
  'esc_html_e',
  'esc_html_x',
  'esc_attr__',
  'esc_attr_e',
  'esc_attr_x',
  'translate',
  'translate_with_gettext_context',
]);

// ---------------------------------------------------------------------------
// Dynamic-data functions – string args are keys/identifiers, not user-visible text
// ---------------------------------------------------------------------------
const DYNAMIC_KEY_FUNCTIONS = new Set([
  // ACF / Advanced Custom Fields
  'get_field',
  'get_sub_field',
  'the_field',
  'the_sub_field',
  'have_rows',
  'get_row_layout',
  // WordPress options / meta
  'get_option',
  'update_option',
  'add_option',
  'delete_option',
  'get_theme_mod',
  'set_theme_mod',
  'get_post_meta',
  'update_post_meta',
  'add_post_meta',
  'delete_post_meta',
  'get_user_meta',
  'update_user_meta',
  // Transients / cache
  'get_transient',
  'set_transient',
  'delete_transient',
  'wp_cache_get',
  'wp_cache_set',
  // Registration
  'register_post_type',
  'register_taxonomy',
  'add_image_size',
  // Template / asset helpers
  'get_template_part',
  'get_template_directory_uri',
  'get_stylesheet_directory_uri',
  'plugins_url',
  // Hook functions
  'add_action',
  'add_filter',
  'do_action',
  'apply_filters',
  'has_action',
  'remove_action',
  'remove_filter',
]);

// Matches the tail of a function call before the opening quote.
// Handles cases like:  funcName(   or   funcName( $arg,
const FUNC_CALL_RE = /\b([\w]+)\s*\([^)]*,?\s*$/

// ---------------------------------------------------------------------------
// Heuristics – strings to SKIP (not user-visible text)
// ---------------------------------------------------------------------------

/** Returns true if the string is very likely a technical/non-visible value. */
function isTechnicalString(text: string, lineContent: string, quoteStart: number): boolean {
  const trimmed = text.trim();

  // Empty or single character
  if (trimmed.length < 2) {
    return true;
  }

  // Pure digits / numbers / version strings
  if (/^[\d.,: ]+$/.test(trimmed)) {
    return true;
  }

  // No letters at all (e.g. symbols, punctuation, whitespace-only)
  if (!/[a-zA-Z]/.test(trimmed)) {
    return true;
  }

  // URLs
  if (/^https?:\/\/|^\/\/|^www\./i.test(trimmed)) {
    return true;
  }

  // File-like paths or extensions
  if (/[/\\]/.test(trimmed)) {
    return true;
  }
  if (/\.(php|js|ts|css|scss|less|html|htm|jpg|jpeg|png|gif|svg|ico|woff|woff2|ttf|eot|json|xml|csv|txt|md)$/i.test(trimmed)) {
    return true;
  }

  // HTML tags or fragments (starts with < or ends with >)
  if (/^</.test(trimmed) || />$/.test(trimmed)) {
    return true;
  }

  // CSS class list: one or more space-separated lowercase-kebab tokens
  //   e.g. "btn btn-primary", "container-fluid", "d-flex align-items-center"
  if (/^[a-z][a-z0-9-]*(\s+[a-z][a-z0-9-]*)*$/.test(trimmed)) {
    return true;
  }

  // All-uppercase (looks like a PHP constant)
  if (/^[A-Z][A-Z0-9_]+$/.test(trimmed)) {
    return true;
  }

  // Common WordPress hook / option / meta-key patterns:
  // starts with well-known WP prefixes and contains only identifier chars
  if (
    /^(wp_|wc_|woo_|get_|the_|add_|do_|apply_|has_|is_|in_|pre_|post_|after_|before_|remove_|admin_|user_|site_|home_|blog_|hook_|filter_|action_)/.test(
      trimmed
    ) &&
    /^[\w_]+$/.test(trimmed)
  ) {
    return true;
  }

  // Regex-like strings
  if (/^[\^$\[\(\\]/.test(trimmed)) {
    return true;
  }

  // Looks like a PHP/JS template placeholder or format specifier
  if (/^%[sdfe]$/.test(trimmed)) {
    return true;
  }

  // Check surrounding context in the line --------------------------------

  const before = lineContent.substring(0, quoteStart).trimEnd();

  // Array key context: `['string']` or `["string"]`
  if (before.endsWith('[')) {
    return true;
  }

  // PHP associative array with technical key: 'class' => '...', 'id' => '...'
  if (before.match(/['"](?:class|id|name|type|action|method|for|href|src|value|role|style|rel|target|enctype|data-[\w-]+|aria-[\w-]+)['"]\s*=>\s*$/i)) {
    return true;
  }

  // HTML class attribute context inside a PHP echo string: class="  or class='
  if (before.match(/\bclass\s*=\s*["']?\s*$/i)) {
    return true;
  }

  // The string is right after a `->` or `::` (method/property chain)
  if (/(->\s*|\:\:\s*)$/.test(before)) {
    return true;
  }

  // String used directly as a function name call target
  // e.g.  add_action( 'my_hook', ...  ← first arg of non-i18n func
  // We consider it technical if the calling function is NOT an i18n function
  // and the string looks slug-like (no spaces, no uppercase start)
  if (/^[a-z][\w_-]*$/.test(trimmed)) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// String parser – extracts quoted literals from a single PHP line
// ---------------------------------------------------------------------------

interface ExtractedString {
  text: string;
  quoteStart: number; // index of the opening quote in `line`
}

/**
 * Extracts all string literals from a single line of PHP source.
 * Handles escaped quotes inside strings. Does NOT parse heredoc/nowdoc.
 *
 * Returns the raw text between quotes along with the column of the opening quote.
 */
function extractStringsFromLine(line: string): ExtractedString[] {
  const strings: ExtractedString[] = [];
  let i = 0;

  // Strip single-line PHP comments to avoid false positives
  // (// comment  or  # comment)
  // We do a simple scan – will stop at the first // or # not inside a string
  // Note: we still need to walk the string to find those, so we detect inside the loop.

  while (i < line.length) {
    const ch = line[i];

    // Single-line comment starts (outside of a string we've already handled)
    if (ch === '/' && line[i + 1] === '/') {
      break; // rest of line is a comment
    }
    if (ch === '#') {
      break; // PHP # comment
    }
    // Block comment start – just skip to end of line for safety
    if (ch === '/' && line[i + 1] === '*') {
      break;
    }

    if (ch === "'" || ch === '"') {
      const quoteChar = ch;
      const quoteStart = i;
      i++; // move past opening quote
      let text = '';
      let closed = false;

      while (i < line.length) {
        const c = line[i];
        if (c === '\\') {
          // escaped character
          i++;
          if (i < line.length) {
            text += line[i];
            i++;
          }
          continue;
        }
        if (c === quoteChar) {
          closed = true;
          i++; // move past closing quote
          break;
        }
        text += c;
        i++;
      }

      if (closed && text.length > 0) {
        strings.push({ text, quoteStart });
      }
    } else {
      i++;
    }
  }

  return strings;
}

// ---------------------------------------------------------------------------
// i18n context detector
// ---------------------------------------------------------------------------

/**
 * Returns true if the string at `quoteStart` should be skipped because it is
 * an argument to a WP i18n function (already translated) or a dynamic-data
 * function (field key, option name, hook name, etc.).
 */
function isSkippedByFunctionContext(line: string, quoteStart: number): boolean {
  const before = line.substring(0, quoteStart).trimEnd();
  const m = before.match(FUNC_CALL_RE);
  if (!m) { return false; }
  return I18N_FUNCTIONS.has(m[1]) || DYNAMIC_KEY_FUNCTIONS.has(m[1]);
}

// ---------------------------------------------------------------------------
// HTML text-node heuristics
// ---------------------------------------------------------------------------

/** Returns true if an HTML text node is technical / non-translatable. */
function isHtmlTextTechnical(text: string): boolean {
  const t = text.trim();
  if (t.length < 3) { return true; }
  if (!/[a-zA-Z]/.test(t)) { return true; }
  if (/^[\d\s.,:/\-\u2013\u2014]+$/.test(t)) { return true; }
  // HTML entity only, e.g. &copy;
  if (/^(&[a-zA-Z]+;|\s)+$/.test(t)) { return true; }
  if (/^https?:\/\/|^\/[a-z]/i.test(t)) { return true; }
  // CSS class-like list
  if (/^[a-z][a-z0-9-]*(\s+[a-z][a-z0-9-]*)*$/.test(t)) { return true; }
  // Mustache / template placeholder
  if (/^\{\{[\s\S]+\}\}$/.test(t)) { return true; }
  if (/^[A-Z][A-Z0-9_]+$/.test(t)) { return true; }
  return false;
}

// ---------------------------------------------------------------------------
// HTML text-node scanner
//
// Extracts text that lives BETWEEN HTML tags (i.e., not inside <...>).
// Class attributes and all other attribute values are inside tags and are
// therefore naturally excluded.
// ---------------------------------------------------------------------------

function scanHtmlTextNodes(content: string, filePath: string, minLength: number): HardcodedString[] {
  const results: HardcodedString[] = [];
  const originalLines = content.split('\n');

  // Erase PHP blocks, preserving newlines for accurate line numbers
  let stripped = content.replace(/<\?(?:php|=)?[\s\S]*?\?>/gi, (m) =>
    m.replace(/[^\n]/g, ' ')
  );
  // Erase HTML comments
  stripped = stripped.replace(/<!--[\s\S]*?-->/g, (m) =>
    m.replace(/[^\n]/g, ' ')
  );
  // Erase <script> and <style> blocks
  stripped = stripped.replace(
    /<(?:script|style)[^>]*>[\s\S]*?<\/(?:script|style)>/gi,
    (m) => m.replace(/[^\n]/g, ' ')
  );

  let inTag = false;
  let textBuffer = '';
  let textLine = 0;
  let textCol = 0;
  let line = 0;
  let col = 0;

  const flush = () => {
    const text = textBuffer.trim();
    textBuffer = '';
    if (text.length >= minLength && /[a-zA-Z]/.test(text) && !isHtmlTextTechnical(text)) {
      results.push({
        file: filePath,
        line: textLine,
        column: textCol,
        text,
        lineContent: originalLines[textLine]?.trim() ?? '',
      });
    }
  };

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];

    if (ch === '\n') {
      if (!inTag && textBuffer.trim()) { flush(); } else { textBuffer = ''; }
      line++;
      col = 0;
      continue;
    }

    col++;

    if (inTag) {
      // Everything inside a tag (attributes, values) is completely ignored
      if (ch === '>') {
        inTag = false;
        textBuffer = '';
        textLine = line;
        textCol = col;
      }
    } else {
      if (ch === '<') {
        flush();
        inTag = true;
      } else {
        if (textBuffer.length === 0 && (ch === ' ' || ch === '\t')) {
          textCol = col;
        } else {
          if (textBuffer.length === 0) { textCol = col; }
          textBuffer += ch;
        }
      }
    }
  }

  if (!inTag && textBuffer.trim()) { flush(); }
  return results;
}

// ---------------------------------------------------------------------------
// PHP string scanner (single file)
// ---------------------------------------------------------------------------

/**
 * Returns true if the string at `quoteStart` is part of an `echo` or `print`
 * statement, i.e. it will actually be rendered to the page.
 *
 * Examples that match:
 *   echo 'Hello World';
 *   echo "Welcome " . $name;
 *   print 'Done.';
 *   <?php echo 'Foo'; ?>
 */
function isInOutputStatement(line: string, quoteStart: number): boolean {
  const before = line.substring(0, quoteStart);

  // Must have echo or print somewhere before the string
  const echoMatch = before.match(/\b(?:echo|print)\b/);
  if (!echoMatch) { return false; }

  // The string must be a DIRECT operand of echo/print, not nested inside a
  // function call.  Count paren depth between the keyword and the quote:
  // depth > 0  means we are inside at least one function call → skip.
  const afterKeyword = before.substring(echoMatch.index! + echoMatch[0].length);
  let depth = 0;
  for (const ch of afterKeyword) {
    if (ch === '(') { depth++; }
    else if (ch === ')') { depth--; }
  }
  return depth === 0;
}

function scanPhpStrings(content: string, filePath: string, minLength: number): HardcodedString[] {
  const lines = content.split('\n');
  const results: HardcodedString[] = [];
  let inBlockComment = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    let lineContent = lines[lineIndex];

    if (inBlockComment) {
      const endIdx = lineContent.indexOf('*/');
      if (endIdx !== -1) {
        inBlockComment = false;
        lineContent = lineContent.substring(endIdx + 2);
      } else {
        continue;
      }
    }

    const blockStart = lineContent.indexOf('/*');
    if (blockStart !== -1) {
      const blockEnd = lineContent.indexOf('*/', blockStart + 2);
      if (blockEnd === -1) {
        inBlockComment = true;
        lineContent = lineContent.substring(0, blockStart);
      } else {
        lineContent =
          lineContent.substring(0, blockStart) +
          lineContent.substring(blockEnd + 2);
      }
    }

    for (const { text, quoteStart } of extractStringsFromLine(lineContent)) {
      if (text.length < minLength) { continue; }
      // Only flag strings that are directly echoed/printed to the page
      if (!isInOutputStatement(lineContent, quoteStart)) { continue; }
      if (isSkippedByFunctionContext(lineContent, quoteStart)) { continue; }
      if (isTechnicalString(text, lineContent, quoteStart)) { continue; }

      results.push({
        file: filePath,
        line: lineIndex,
        column: quoteStart,
        text,
        lineContent: lines[lineIndex].trim(),
      });
    }
  }
  return results;
}

/** Scans a single PHP file for both PHP string literals and HTML text nodes. */
function scanPhpFile(filePath: string, minLength: number): HardcodedString[] {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }

  const phpStrings = scanPhpStrings(content, filePath, minLength);
  const htmlNodes = scanHtmlTextNodes(content, filePath, minLength);

  // Merge and deduplicate by (line, text) – avoids double-reporting a string
  // that appears in both passes (e.g. an echo of an HTML text node)
  const seen = new Set<string>(phpStrings.map((s) => `${s.line}:${s.text}`));
  const unique = [...phpStrings];
  for (const node of htmlNodes) {
    const key = `${node.line}:${node.text}`;
    if (!seen.has(key)) { seen.add(key); unique.push(node); }
  }
  unique.sort((a, b) => a.line - b.line || a.column - b.column);
  return unique;
}

// ---------------------------------------------------------------------------
// Workspace scanner
// ---------------------------------------------------------------------------

export async function scanWorkspace(
  progress?: vscode.Progress<{ message?: string; increment?: number }>
): Promise<FileScanResult[]> {
  const config = vscode.workspace.getConfiguration('untranslatedStringsFinder');
  const excludePatterns: string[] = config.get('excludePatterns') ?? [
    '**/node_modules/**',
    '**/vendor/**',
    '**/.git/**',
    '**/functions.php',
    '**/functions/**',
  ];
  const minLength: number = config.get('minStringLength') ?? 2;

  // Build a single exclude glob pattern
  const excludeGlob = `{${excludePatterns.join(',')}}`;

  // Find all PHP files
  const phpFiles = await vscode.workspace.findFiles('**/*.php', excludeGlob);

  const results: FileScanResult[] = [];
  const total = phpFiles.length;
  let processed = 0;

  for (const fileUri of phpFiles) {
    const filePath = fileUri.fsPath;
    const relativePath = vscode.workspace.asRelativePath(filePath);

    progress?.report({
      message: `Scanning ${relativePath}`,
      increment: total > 0 ? 100 / total : 0,
    });

    const strings = scanPhpFile(filePath, minLength);
    if (strings.length > 0) {
      results.push({ file: filePath, strings });
    }

    processed++;
  }

  // Sort results alphabetically by file path
  results.sort((a, b) => a.file.localeCompare(b.file));

  return results;
}
