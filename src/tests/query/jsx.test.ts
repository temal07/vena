/**
 * JSX elements as calls: `<C a={x}>{kid}</C>` is C called with
 * `{ a: x, children: kid }`, so props reach the component's parameters,
 * across files too. Built-in tags (`<div>`) call nothing.
 */
import { expect, test } from 'bun:test';
import { graphOf } from './helpers';
import { type Graph, indexGraph, resolveTarget, traverse } from '../../scripts/query';

const lines = (...l: string[]) => l.join("\n");

async function reachIn(files: Record<string, string>, address: string): Promise<string[]> {
    const { graph, done } = await graphOf(files);
    await done();
    const [start] = resolveTarget(graph as Graph, address);
    expect(start).toBeDefined();
    const result = traverse(graph as Graph, indexGraph(graph as Graph), start!, { direction: "forward", strict: false, maxDepth: 30, maxNodes: 1000 });
    return [...new Set(result.steps.map((s) => `${s.node.file.split("/").pop()}:${s.node.name}@${s.node.line}`))].sort();
}

const TEMPLATE = lines(
    "export function Invite({ name, showSender }: { name: string; showSender: boolean }) {", // 1
    "  const line = showSender ? name : 'someone';",                                         // 2
    "  return <p>{line}</p>;",                                                                // 3
    "}",
);

test("jsx: a prop reaches the destructured parameter of an imported component", async () => {
    const found = await reachIn({
        "tpl.tsx": TEMPLATE,
        "send.tsx": lines(
            "import { Invite } from './tpl';",                                   // 1
            "export function send(settings: { showSender: boolean }) {",         // 2
            "  const showSender = settings.showSender;",                         // 3
            "  return <Invite name='x' showSender={showSender} />;",             // 4
            "}",
        ),
    }, "send.tsx:3:showSender");
    expect(found).toContain("tpl.tsx:showSender@1");
    expect(found).toContain("tpl.tsx:line@2");
    // `name` is the other prop: showSender doesn't land in it.
    expect(found).not.toContain("tpl.tsx:name@1");
});

test("jsx: children and spread props land in props.children and props' fields", async () => {
    const found = await reachIn({
        "a.tsx": lines(
            "function Card(props: { title: string; children: unknown }) {",     // 1
            "  const t = props.title;",                                          // 2
            "  const body = props.children;",                                    // 3
            "  return <section>{t}{body}</section>;",                            // 4
            "}",
            "export function page(bio: string, opts: { title: string; children: unknown }) {", // 6
            "  return [<Card title='x'>{bio}</Card>, <Card {...opts} />];",      // 7
            "}",
        ),
    }, "a.tsx:6:bio");
    expect(found).toContain("a.tsx:body@3");
    expect(found).not.toContain("a.tsx:t@2");
});

test("jsx: a dotted component name resolves; a built-in tag calls nothing", async () => {
    const found = await reachIn({
        "a.tsx": lines(
            "const Menu = { Item: ({ label }: { label: string }) => <li>{label}</li> };", // 1
            "function title(title: string) { return title; }",                          // 2
            "export function page(raw: string) {",                                      // 3
            "  return [<Menu.Item label={raw} />, <div title={raw} />];",               // 4
            "}",
        ),
    }, "a.tsx:3:raw");
    expect(found).toContain("a.tsx:label@1");
    // `<div title>` is an attribute of an element, not a call of `title`.
    expect(found).not.toContain("a.tsx:title@2");
});

test("jsx: a component passed in as a prop gets the props it is rendered with", async () => {
    const found = await reachIn({
        "a.tsx": lines(
            "function Row({ render: Cell, value }: { render: (p: { v: string }) => unknown; value: string }) {", // 1
            "  return <Cell v={value} />;",                                                                      // 2
            "}",
            "export function page(raw: string) {",                                                               // 4
            "  return <Row render={({ v }) => <b>{v}</b>} value={raw} />;",                                     // 5
            "}",
        ),
    }, "a.tsx:4:raw");
    expect(found).toContain("a.tsx:value@1");
    expect(found).toContain("a.tsx:v@5");
});

test("jsx: a component from a package has no code of ours, so its props go where the element goes", async () => {
    const found = await reachIn({
        "a.tsx": lines(
            "import { Button } from 'some-ui';",                 // 1
            "export function page(label: string) {",            // 2
            "  const el = <Button label={label} />;",           // 3
            "  return el;",                                      // 4
            "}",
        ),
    }, "a.tsx:2:label");
    expect(found).toContain("a.tsx:el@3");
});

test("jsx: createElement(C, props) from react is <C {...props} />; createElement('div') calls nothing", async () => {
    const found = await reachIn({
        "tpl.tsx": TEMPLATE,
        "send.ts": lines(
            "import { createElement } from 'react';",                                  // 1
            "import * as React from 'react';",                                         // 2
            "import { Invite } from './tpl';",                                         // 3
            "function showSender(v: boolean) { return v; }",                           // 4
            "export function send(settings: { showSender: boolean }) {",               // 5
            "  const showSender = settings.showSender;",                               // 6
            "  return [createElement(Invite, { name: 'x', showSender }), React.createElement('div', { showSender })];", // 7
            "}",
        ),
    }, "send.ts:6:showSender");
    expect(found).toContain("tpl.tsx:showSender@1");
    expect(found).not.toContain("send.ts:v@4");
});

test("jsx: a createElement that isn't react's is an ordinary call", async () => {
    const found = await reachIn({
        "tpl.tsx": TEMPLATE,
        "send.ts": lines(
            "import { Invite } from './tpl';",                                          // 1
            "function createElement(kind: unknown, opts: { showSender: boolean }) { return opts; }", // 2
            "export function send(flag: boolean) {",                                    // 3
            "  return createElement(Invite, { showSender: flag });",                    // 4
            "}",
        ),
    }, "send.ts:3:flag");
    expect(found).toContain("send.ts:opts@2");
    expect(found).not.toContain("tpl.tsx:showSender@1");
});

const CARDS = lines(
    "export function Card(props: { title: string; children: unknown }) {",   // 1
    "  const t = props.title;",                                              // 2
    "  const body = props.children;",                                        // 3
    "  return [t, body];",                                                   // 4
    "}",
    "export function Box({ children }: { children: unknown }) {",            // 6
    "  const inner = children;",                                             // 7
    "  return inner;",                                                       // 8
    "}",
);

test("jsx: createElement's children past the props land in props.children, as in JSX", async () => {
    const found = await reachIn({
        "tpl.ts": CARDS,
        "send.ts": lines(
            "import { createElement } from 'react';",                       // 1
            "import { Card } from './tpl';",                                 // 2
            "export function page(bio: string) {",                           // 3
            "  return createElement(Card, { title: 'x' }, bio);",            // 4
            "}",
        ),
    }, "send.ts:3:bio");
    expect(found).toContain("tpl.ts:body@3");
    expect(found).not.toContain("tpl.ts:t@2");
});

test("jsx: with null props, several children still reach a destructured children", async () => {
    const found = await reachIn({
        "tpl.ts": CARDS,
        "send.ts": lines(
            "import * as React from 'react';",                               // 1
            "import { Box } from './tpl';",                                  // 2
            "export function page(bio: string) {",                           // 3
            "  return React.createElement(Box, null, 'hi', bio);",           // 4
            "}",
        ),
    }, "send.ts:3:bio");
    expect(found).toContain("tpl.ts:inner@7");
});

test("jsx: with props from a variable, its fields and the children both reach the component", async () => {
    const files = {
        "tpl.ts": CARDS,
        "send.ts": lines(
            "import { createElement } from 'react';",                       // 1
            "import { Card } from './tpl';",                                 // 2
            "export function page(bio: string, opts: { title: string }) {",  // 3
            "  return createElement(Card, opts, bio);",                      // 4
            "}",
        ),
    };
    const fromBio = await reachIn(files, "send.ts:3:bio");
    expect(fromBio).toContain("tpl.ts:body@3");
    expect(fromBio).not.toContain("tpl.ts:t@2");
    const fromOpts = await reachIn(files, "send.ts:3:opts");
    expect(fromOpts).toContain("tpl.ts:t@2");
});

// A spread child is a list of children, so even alone it makes an array: it
// still has to reach `children`, through the same `inner` Box reads.
test("jsx: a spread child (createElement(C, null, ...kids)) reaches children", async () => {
    const found = await reachIn({
        "tpl.ts": CARDS,
        "send.ts": lines(
            "import { createElement } from 'react';",                       // 1
            "import { Box } from './tpl';",                                  // 2
            "export function page(kids: string[]) {",                        // 3
            "  return createElement(Box, null, ...kids);",                   // 4
            "}",
        ),
    }, "send.ts:3:kids");
    expect(found).toContain("tpl.ts:inner@7");
});
