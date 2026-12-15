import ts from "typescript";
import type { ToolkitConfig } from "./types.js";

export interface ConvertedJsxText {
  key: string;
  expression: string;
  line: number;
  column: number;
}

export interface ConversionResult {
  code: string;
  converted: ConvertedJsxText[];
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx") || file.endsWith(".js")) return ts.ScriptKind.JSX;
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts"))
    return ts.ScriptKind.TS;
  return ts.ScriptKind.Unknown;
}

export function decodeJsxEntities(value: string): string | undefined {
  const supportedEntities = /&(amp|lt|gt|quot|apos|nbsp|#39|#\d+|#x[\da-f]+);/gi;
  for (const match of value.matchAll(/&(?:[a-zA-Z][\w.-]*|#\w+);/g)) {
    if (!match[0].match(supportedEntities)) return undefined;
  }
  return value.replace(
    supportedEntities,
    (entity, name: string) => {
      const named: Record<string, string> = {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
        nbsp: "\u00a0",
        "#39": "'",
      };
      const lower = name.toLowerCase();
      if (named[lower]) return named[lower];
      const codePoint = lower.startsWith("#x")
        ? Number.parseInt(lower.slice(2), 16)
        : Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    },
  );
}

export function normalizeJsxText(value: string): string {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  return lines
    .map((line, index) => {
      let normalized = line.replace(/\t/g, " ");
      if (index > 0) normalized = normalized.replace(/^\s+/, "");
      if (index < lines.length - 1) normalized = normalized.replace(/\s+$/, "");
      return normalized;
    })
    .filter(Boolean)
    .join(" ")
    .trim();
}

function translationCallee(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  config: ToolkitConfig,
): string | undefined {
  const functions = new Set(config.functions ?? ["t"]);
  const hooks = new Set(config.hooks ?? ["useTranslation"]);
  const i18nObjects = new Set(config.i18nObjects ?? ["i18n", "i18next"]);
  let scope: ts.Node | undefined = node;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) {
    scope = scope.parent;
  }

  while (scope) {
    const bindings = new Map<string, string>();
    const visit = (current: ts.Node): void => {
      if (current !== scope && ts.isFunctionLike(current)) return;
      if (ts.isImportDeclaration(current) && current.importClause) {
        const clause = current.importClause;
        if (clause.name && i18nObjects.has(clause.name.text)) {
          bindings.set(clause.name.text, `${clause.name.text}.t`);
        }
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          const localName = clause.namedBindings.name.text;
          if (i18nObjects.has(localName)) {
            bindings.set(localName, `${localName}.t`);
          }
        } else if (
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings)
        ) {
          for (const element of clause.namedBindings.elements) {
            const importedName = element.propertyName?.text ?? element.name.text;
            if (functions.has(importedName)) {
              bindings.set(element.name.text, element.name.text);
            } else if (i18nObjects.has(importedName)) {
              bindings.set(element.name.text, `${element.name.text}.t`);
            }
          }
        }
      }
      if (
        ts.isVariableDeclaration(current) &&
        current.initializer &&
        ts.isCallExpression(current.initializer) &&
        ts.isIdentifier(current.initializer.expression) &&
        hooks.has(current.initializer.expression.text)
      ) {
        const name = current.name;
        if (ts.isObjectBindingPattern(name)) {
          for (const element of name.elements) {
            if (!ts.isIdentifier(element.name)) continue;
            const property = element.propertyName
              ? ts.isIdentifier(element.propertyName)
                ? element.propertyName.text
                : undefined
              : element.name.text;
            if (property && functions.has(property)) {
              bindings.set(element.name.text, element.name.text);
            } else if (property && i18nObjects.has(property)) {
              bindings.set(element.name.text, `${element.name.text}.t`);
            }
          }
        } else if (ts.isArrayBindingPattern(name)) {
          const first = name.elements[0];
          if (
            first &&
            ts.isBindingElement(first) &&
            ts.isIdentifier(first.name) &&
            functions.has("t")
          ) {
            bindings.set(first.name.text, first.name.text);
          }
        } else if (ts.isIdentifier(name) && functions.has("t")) {
          bindings.set(name.text, `${name.text}.t`);
        }
      }
      ts.forEachChild(current, visit);
    };

    if (ts.isSourceFile(scope)) visit(sourceFile);
    else visit(scope);
    const firstBinding = bindings.values().next();
    if (!firstBinding.done) return firstBinding.value;
    scope = scope.parent;
    while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) {
      scope = scope.parent;
    }
  }
  return undefined;
}

function isExcludedText(node: ts.JsxText, transComponents: Set<string>): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isJsxElement(current) || ts.isJsxSelfClosingElement(current)) {
      const opening = ts.isJsxElement(current) ? current.openingElement : current;
      const tag = opening.tagName;
      if (ts.isIdentifier(tag)) {
        const name = tag.text.toLowerCase();
        if (
          transComponents.has(tag.text) ||
          ["script", "style", "pre", "code", "textarea"].includes(name)
        ) {
          return true;
        }
      }
    }
    current = current.parent;
  }
  return false;
}

export function wrapApplicationText(file: string, text: string): string {
  if (!/\.[jt]sx?$/.test(file) || !/(<[A-Za-z>]|\bt\s*\()/.test(text)) return text;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  if ((source as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.length) return text;
  const runtime = "@sanyimah/swd-translation-checker/runtime";
  const config = { functions: ["t"], hooks: [], i18nObjects: [] };
  let imported = false;
  let called = false;
  let blocked = false;
  const inspect = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "t") {
      const spec = node.parent;
      if (ts.isImportSpecifier(spec) && !spec.isTypeOnly && !spec.propertyName &&
          !spec.parent.parent.isTypeOnly &&
          ts.isStringLiteral(spec.parent.parent.parent.moduleSpecifier) &&
          spec.parent.parent.parent.moduleSpecifier.text === runtime) imported = true;
      else if (ts.isCallExpression(spec) && spec.expression === node) called = true;
      else blocked = true;
    }
    ts.forEachChild(node, inspect);
  };
  inspect(source);
  if (blocked) return text;
  if (imported) return convertJsxText(file, text, config).code;
  if (!ts.isExternalModule(source)) return text;
  let offset = source.statements[0]?.getStart(source) ?? 0;
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    offset = statement.end;
  }
  const withImport = text.slice(0, offset) + (offset ? "\n" : "") +
    `import { t } from "${runtime}";\n` + text.slice(offset);
  const result = convertJsxText(file, withImport, config);
  return called || result.converted.length ? result.code : text;
}

export function convertJsxText(
  file: string,
  text: string,
  config: ToolkitConfig = {},
): ConversionResult {
  const sourceFile = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file),
  );
  const edits: TextEdit[] = [];
  const converted: ConvertedJsxText[] = [];
  const transComponents = new Set(config.transComponents ?? ["Trans"]);

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node) && !isExcludedText(node, transComponents)) {
      const raw = text.slice(node.getStart(sourceFile), node.end);
      const key = normalizeJsxText(raw);
      const decoded = decodeJsxEntities(key);
      const callee = translationCallee(node, sourceFile, config);
      if (key && decoded !== undefined && callee) {
        const leadingSpace = /^\s/.test(raw) ? " " : "";
        const trailingSpace = /\s$/.test(raw) ? " " : "";
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(
          node.getStart(sourceFile),
        );
        edits.push({
          start: node.getStart(sourceFile),
          end: node.end,
          replacement: `${leadingSpace}{${callee}(${JSON.stringify(decoded)})}${trailingSpace}`,
        });
        converted.push({
          key: decoded,
          expression: `${callee}(${JSON.stringify(decoded)})`,
          line: line + 1,
          column: character + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  let code = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    code = `${code.slice(0, edit.start)}${edit.replacement}${code.slice(edit.end)}`;
  }
  return { code, converted: converted.reverse() };
}
