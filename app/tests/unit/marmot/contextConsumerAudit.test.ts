import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const app = fileURLToPath(new URL('../../../', import.meta.url));
const context = resolve(app, 'src/context/MarmotContext.tsx');
const removedFields = [
  'clearAll', 'discoverable', 'getClient', 'getInvitationGroupData', 'getPendingRemovals',
  'isPendingMember', 'reloadGroups', 'republishDiscoverability',
];

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function selectsProviderOnly(load: ts.CallExpression): boolean {
  const member = load.parent;
  if (!ts.isPropertyAccessExpression(member) || member.expression !== load || member.name.text !== 'then') return false;
  const call = member.parent;
  if (!ts.isCallExpression(call) || call.expression !== member || call.arguments.length !== 1) return false;
  const select = call.arguments[0];
  if (!ts.isArrowFunction(select) || select.parameters.length !== 1 || !ts.isParenthesizedExpression(select.body)) return false;
  const result = select.body.expression;
  if (!ts.isObjectLiteralExpression(result) || result.properties.length !== 1) return false;
  const field = result.properties[0];
  if (!ts.isPropertyAssignment(field) || field.name.getText() !== 'default') return false;
  const value = field.initializer;
  const parameter = select.parameters[0];
  return ts.isPropertyAccessExpression(value) && value.name.text === 'MarmotProvider' &&
    ts.isIdentifier(value.expression) && ts.isIdentifier(parameter.name) && !parameter.initializer &&
    value.expression.text === parameter.name.text;
}

it('AC-CTXT-1: every context field has a production consumer or an explicit acceptance contract', () => {
  const api = parse(context).statements.find((node): node is ts.InterfaceDeclaration =>
    ts.isInterfaceDeclaration(node) && node.name.text === 'MarmotContextValue');
  expect(api).toBeDefined();
  const fields = api!.members.map((member) => member.name!.getText());
  const consumers = new Set<string>();
  const unauditedCalls: string[] = [];
  const legacyImports: string[] = [];
  const config = ts.readConfigFile(resolve(app, 'tsconfig.json'), ts.sys.readFile);
  expect(config.error).toBeUndefined();
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, app);
  const resolutionCache = ts.createModuleResolutionCache(app, (name) => name, options);
  const sources = ['src', 'pages'].flatMap((dir) =>
    ts.sys.readDirectory(resolve(app, dir), ['.ts', '.tsx', '.js', '.jsx'], ['**/*.d.ts']));
  for (const file of sources.filter((file) => file !== context)) {
    const source = parse(file);
    const hooks = new Set<string>();
    const isContextModule = (specifier: ts.Node | undefined) => specifier && ts.isStringLiteralLike(specifier) &&
      ts.resolveModuleName(specifier.text, file, options, ts.sys, resolutionCache).resolvedModule?.resolvedFileName === context;
    const report = (node: ts.Node) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      unauditedCalls.push(`${file}:${line + 1}`);
    };
    for (const statement of source.statements) {
      if ((!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) ||
        !isContextModule(statement.moduleSpecifier)) continue;
      if (ts.isExportDeclaration(statement)) {
        report(statement);
        continue;
      }
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) {
        report(statement);
        continue;
      }
      for (const binding of bindings.elements) {
        const imported = (binding.propertyName ?? binding.name).text;
        if (imported === 'useMarmot' || imported === 'useSessionSignals') hooks.add(binding.name.text);
        if (['PairingDigestDispatch', 'applyPairingAdmissionDigest', 'resolveAndApplyPairingAdmissionDigest'].includes(imported)) {
          legacyImports.push(`${file}: ${imported}`);
        }
      }
    }

    const visit = (node: ts.Node) => {
      if (ts.isExternalModuleReference(node) && isContextModule(node.expression)) report(node);
      if (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
        isContextModule(node.arguments[0]) &&
        !(node.expression.kind === ts.SyntaxKind.ImportKeyword && selectsProviderOnly(node))) report(node);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && hooks.has(node.expression.text)) {
        const parent = node.parent;
        if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name) &&
          parent.name.elements.every((element) => !element.dotDotDotToken)) {
          for (const element of parent.name.elements) {
            const name = element.propertyName ?? element.name;
            if (ts.isIdentifier(name) || ts.isStringLiteral(name)) consumers.add(name.text);
            else report(element);
          }
        } else if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
          consumers.add(parent.name.text);
        } else report(node);
      }
      if (ts.isIdentifier(node) && hooks.has(node.text)) {
        const parent = node.parent;
        if (!ts.isImportSpecifier(parent) && !ts.isTypeQueryNode(parent) &&
          !(ts.isCallExpression(parent) && parent.expression === node)) report(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  expect(unauditedCalls).toEqual([]);
  expect(legacyImports).toEqual([]);
  expect(removedFields.filter((field) => fields.includes(field) || consumers.has(field))).toEqual([]);
  expect([...consumers].filter((field) => !fields.includes(field))).toEqual([]);
  // AC-MT-1 exercises this readiness contract in lifecycleEntryPoints.property.test.ts.
  expect(fields).toContain('whenReady');
  expect(fields.filter((field) => field !== 'whenReady' && !consumers.has(field))).toEqual([]);
}, 30_000);
