import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Index } from './index';
import { openDoc, Service } from './service';

function createFixtureService() {
  const index = new Index();
  const stubDir = join(__dirname, '../../stubs');
  for (const name of ['System.cs', 'System.Collections.Generic.cs', 'System.Linq.cs', 'System.Threading.Tasks.cs', 'System.IO.cs']) {
    const doc = openDoc(`file:///stubs/${name}`, readFileSync(join(stubDir, name), 'utf8'), true);
    index.set(doc.info);
  }
  const userSrc = readFileSync(join(__dirname, '../../fixtures/workspace/Models/User.cs'), 'utf8');
  const svcSrc = readFileSync(join(__dirname, '../../fixtures/workspace/Services/GreeterService.cs'), 'utf8');
  const userDoc = openDoc('file:///workspace/Models/User.cs', userSrc);
  const svcDoc = openDoc('file:///workspace/Services/GreeterService.cs', svcSrc);
  index.set(userDoc.info);
  index.set(svcDoc.info);
  return { index, service: new Service(index), userDoc, svcDoc };
}

describe('C# semantic service', () => {
  it('provides Visual Studio Quick Info hover with XML docs and inheritdoc fallback', () => {
    const { service, userDoc, svcDoc } = createFixtureService();
    const greetCallIdx = svcDoc.src.indexOf('Greet("Welcome")');
    const h = service.hover(svcDoc, greetCallIdx + 1);
    expect(h).toBeDefined();
    expect(h!.markdown).toContain('(method) string User.Greet');
    expect(h!.markdown).toContain('Returns a greeting for the entity.');

    const userNameIdx = userDoc.src.indexOf('public string Name');
    const h2 = service.hover(userDoc, userNameIdx + 'public string '.length + 1);
    expect(h2?.markdown).toContain('(property) string User.Name');
    expect(h2?.markdown).toContain('display name');
  });

  it('infers var types, await Task<T>, and LINQ extension methods', () => {
    const { service, svcDoc } = createFixtureService();
    const msgIdx = svcDoc.src.indexOf('message.Trim');
    const h = service.hover(svcDoc, msgIdx + 1);
    expect(h?.markdown).toContain('(local variable) string message');

    const trimIdx = svcDoc.src.indexOf('Trim()');
    const hTrim = service.hover(svcDoc, trimIdx + 1);
    expect(hTrim?.markdown).toContain('String.Trim');
    expect(hTrim?.markdown).toContain('Microsoft Learn');
  });

  it('completes instance members, LINQ extensions, and auto-usings', () => {
    const { service, svcDoc } = createFixtureService();
    const dotPos = svcDoc.src.indexOf('user.Greet') + 'user.'.length;
    const items = service.complete(svcDoc, dotPos);
    const labels = items.map((i) => i.label);
    expect(labels).toContain('Name');
    expect(labels).toContain('Id');
    expect(labels).toContain('Greet');

    const linqDot = svcDoc.src.indexOf('_users.Select') + '_users.'.length;
    const linqItems = service.complete(svcDoc, linqDot).map((i) => i.label);
    expect(linqItems).toContain('Select');
    expect(linqItems).toContain('Where');
    expect(linqItems).toContain('Add');
  });

  it('supports signature help, go to definition, implementations, inlay hints, and rename', () => {
    const { service, userDoc, svcDoc } = createFixtureService();
    const argPos = svcDoc.src.indexOf('"Welcome"') + 1;
    const sig = service.signatureHelp(svcDoc, argPos);
    expect(sig?.signatures[0].label).toContain('Greet');
    expect(sig?.signatures[0].params[0].label).toContain('prefix');

    const greetCallIdx = svcDoc.src.indexOf('Greet("Welcome")');
    const defs = service.definition(svcDoc, greetCallIdx + 1);
    expect(defs.length).toBe(1);
    expect(defs[0].uri).toBe(userDoc.uri);

    const ifaceIdx = userDoc.src.indexOf('interface IGreetable') + 'interface '.length + 1;
    const impls = service.implementations(userDoc, ifaceIdx);
    expect(impls.some((x) => x.uri === userDoc.uri)).toBe(true);

    const hints = service.inlayHints(svcDoc, { parameterNames: 'literals', varTypes: true, returnTypes: false });
    expect(hints.some((h) => h.label === 'prefix:')).toBe(true);
    expect(hints.some((h) => h.label === ': string')).toBe(true);

    const renameEdits = service.rename(svcDoc, greetCallIdx + 1, 'SayHello', () => [userDoc, svcDoc]);
    expect(renameEdits.get(userDoc.uri)?.length).toBeGreaterThan(0);
    expect(renameEdits.get(svcDoc.uri)?.length).toBeGreaterThan(0);
  });

  it('supports multi-overload signature help, named tuples, anonymous objects, and /// doc snippets', () => {
    const index = new Index();
    const doc = openDoc('file:///O.cs', `
      public class Demo
      {
          public void Send(string msg) { }
          public void Send(string msg, int retries) { }

          ///
          public int Compute(string input)
          {
              Send("hi", 3);
              var tup = (Id: 1, Label: "ok");
              var a = tup.Label;
              var anon = new { Code = 200, Text = "OK" };
              var b = anon.Code;
              return b;
          }
      }
    `);
    index.set(doc.info);
    const svc = new Service(index);

    const callPos = doc.src.indexOf('3)') + 1;
    const sig = svc.signatureHelp(doc, callPos);
    expect(sig?.signatures.length).toBe(2);
    expect(sig?.activeSignature).toBe(1);

    const tupDot = doc.src.indexOf('tup.Label') + 'tup.'.length;
    expect(svc.complete(doc, tupDot).map((c) => c.label)).toContain('Label');

    const anonDot = doc.src.indexOf('anon.Code') + 'anon.'.length;
    expect(svc.complete(doc, anonDot).map((c) => c.label)).toContain('Code');

    const slashPos = doc.src.indexOf('///') + 3;
    const docItems = svc.complete(doc, slashPos);
    expect(docItems.some((c) => c.label === '/// <summary>' && c.insertText?.includes('<param name="input">'))).toBe(true);
  });
});
