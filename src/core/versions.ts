/**
 * Reports C# language features newer than the project's target C# version.
 */
import type { CompilationUnit, ParseError } from './ast';
import { walk } from './ast';
import type { Token } from './lexer';

export function versionErrors(ast: CompilationUnit, tokens: readonly Token[], targetVersion: number): ParseError[] {
  if (targetVersion >= 14) return [];
  const errors: ParseError[] = [];

  walk(ast, (node) => {
    if (targetVersion < 9) {
      if (node.kind === 'Type' && node.typeKind.startsWith('record')) {
        errors.push({
          message: `Feature 'records' is not available in C# ${targetVersion}. Please use language version 9.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
      if (node.kind === 'Property' && node.hasInit) {
        errors.push({
          message: `Feature 'init-only setters' is not available in C# ${targetVersion}. Please use language version 9.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
      if (node.kind === 'New' && !node.type && !node.isAnonymous) {
        errors.push({
          message: `Feature 'target-typed object creation' is not available in C# ${targetVersion}. Please use language version 9.0 or greater.`,
          start: node.start,
          end: node.start + 3,
        });
      }
    }

    if (targetVersion < 10) {
      if (node.kind === 'Type' && node.typeKind === 'record struct') {
        errors.push({
          message: `Feature 'record structs' is not available in C# ${targetVersion}. Please use language version 10.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
      if (node.kind === 'Namespace' && node.fileScoped) {
        errors.push({
          message: `Feature 'file-scoped namespaces' is not available in C# ${targetVersion}. Please use language version 10.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
      if (node.kind === 'Using' && node.isGlobal) {
        errors.push({
          message: `Feature 'global using directive' is not available in C# ${targetVersion}. Please use language version 10.0 or greater.`,
          start: node.start,
          end: node.start + 6,
        });
      }
    }

    if (targetVersion < 11) {
      if ((node.kind === 'Property' || node.kind === 'Field') && node.modifiers.includes('required')) {
        errors.push({
          message: `Feature 'required members' is not available in C# ${targetVersion}. Please use language version 11.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
      if (node.kind === 'Type' && node.modifiers.includes('file')) {
        errors.push({
          message: `Feature 'file-local types' is not available in C# ${targetVersion}. Please use language version 11.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
    }

    if (targetVersion < 12) {
      if (node.kind === 'Type' && node.primaryParams && !node.typeKind.startsWith('record')) {
        errors.push({
          message: `Feature 'primary constructors' is not available in C# ${targetVersion}. Please use language version 12.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
      if (node.kind === 'Collection' && node.isBracket) {
        errors.push({
          message: `Feature 'collection expressions' is not available in C# ${targetVersion}. Please use language version 12.0 or greater.`,
          start: node.start,
          end: node.start + 1,
        });
      }
    }

    if (targetVersion < 13) {
      if (node.kind === 'Property' && node.modifiers.includes('partial')) {
        errors.push({
          message: `Feature 'partial properties' is not available in C# ${targetVersion}. Please use language version 13.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
    }

    if (targetVersion < 14) {
      if (node.kind === 'Property' && node.extensionTarget !== undefined) {
        errors.push({
          message: `Feature 'extension members' is not available in C# ${targetVersion}. Please use language version 14.0 or greater.`,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
        });
      }
    }
  });

  if (targetVersion < 11) {
    for (const tok of tokens) {
      if (tok.kind === 'string' && tok.raw) {
        errors.push({
          message: `Feature 'raw string literals' is not available in C# ${targetVersion}. Please use language version 11.0 or greater.`,
          start: tok.start,
          end: Math.min(tok.end, tok.start + 3),
        });
      }
    }
  }

  return errors;
}
