import * as NodeAssert from "node:assert/strict";

import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe, it } from "vite-plus/test";

import { toMcpElicitationResponse } from "./CodexMcpElicitation.ts";
import { awaitRegisteredMcpAnswers, classifyMcpElicitation } from "./McpElicitationQuestions.ts";

const classify = (requestedSchema: unknown, mode = "form") =>
  classifyMcpElicitation({
    mode,
    requestedSchema,
    message: "How should we proceed?",
    serverLabel: "decision",
  });

describe("MCP elicitation shape", () => {
  it("keeps consent-shaped forms on the approval card", () => {
    for (const requestedSchema of [
      { type: "object", properties: {} },
      { type: "object" },
      {
        type: "object",
        properties: { approval: { type: "string", enum: ["once", "session", "always"] } },
        required: ["approval"],
      },
      {
        type: "object",
        properties: {
          approval: {
            type: "string",
            oneOf: [
              { const: "once", title: "Allow once" },
              { const: "session", title: "Allow for this session" },
            ],
          },
        },
      },
      {
        type: "object",
        properties: { persist: { type: "boolean", title: "Always allow this tool" } },
      },
    ]) {
      NodeAssert.deepEqual(classify(requestedSchema), { kind: "approval" });
    }
    NodeAssert.deepEqual(classify(undefined, "url"), { kind: "approval" });
  });

  it("keeps a connector approval consent-shaped when it also offers a refusal", () => {
    NodeAssert.deepEqual(
      classify({
        type: "object",
        properties: { approval: { type: "string", enum: ["once", "session", "always", "deny"] } },
      }),
      { kind: "approval" },
    );
    // A field's own key or title is its approval evidence, not the form's metadata.
    NodeAssert.equal(
      classify({
        type: "object",
        properties: { choice: { type: "string", enum: ["once", "always"] } },
      }).kind,
      "questions",
    );
  });

  it("does not treat a field that only refuses as an approval", () => {
    for (const values of [["no", "never"], ["no", "cancel"], ["deny"]]) {
      NodeAssert.equal(
        classify({
          type: "object",
          properties: { access: { type: "string", enum: values } },
        }).kind,
        "questions",
        values.join(),
      );
    }
  });

  it("leaves every mode but form and url to the caller, even when it has no fields", () => {
    for (const mode of ["openai/form", "openaiForm"]) {
      NodeAssert.deepEqual(classify({ type: "object", properties: {} }, mode), {
        kind: "unsupported",
      });
      NodeAssert.deepEqual(classify({ type: "object" }, mode), { kind: "unsupported" });
    }
  });

  it("asks forms whose wording only resembles consent", () => {
    for (const requestedSchema of [
      { type: "object", properties: { terminateSession: { type: "boolean" } } },
      {
        type: "object",
        properties: {
          delete_permanently: { type: "boolean", title: "Permanently delete files?" },
        },
      },
      {
        type: "object",
        properties: { reset: { type: "boolean", description: "Reset the session?" } },
      },
      {
        type: "object",
        properties: {
          approval: { type: "string", enum: ["sessionStorage", "persistentStorage"] },
        },
      },
      {
        type: "object",
        properties: {
          approval: { type: "string", enum: ["session_cookie", "persistent_cookie"] },
        },
      },
      { type: "object", properties: { remind: { type: "string", enum: ["once", "always"] } } },
      {
        type: "object",
        properties: { approval: { type: "string", enum: ["once", "deny_for_session"] } },
      },
    ]) {
      NodeAssert.equal(
        classify(requestedSchema).kind,
        "questions",
        JSON.stringify(requestedSchema),
      );
    }
  });

  it("asks an approval Approve alone cannot answer instead of choosing from its default", () => {
    const requestedSchema = {
      type: "object",
      properties: { approval: { type: "string", enum: ["session", "always"], default: "always" } },
      required: ["approval"],
    };
    NodeAssert.deepEqual(toMcpElicitationResponse({ mode: "form", requestedSchema }, "accept"), {
      action: "cancel",
    });
    const shape = classify(requestedSchema);
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.deepEqual(shape.form.respond({}), { action: "cancel" });
    NodeAssert.deepEqual(shape.form.respond({ approval: "session" }), {
      action: "accept",
      content: { approval: "session" },
      persist: "session",
    });
  });

  it("leaves a form it cannot ask, or in another mode, to the caller", () => {
    NodeAssert.deepEqual(classify({ type: "object", properties: { target: { type: "object" } } }), {
      kind: "unsupported",
    });
    NodeAssert.deepEqual(
      classify({ type: "object", properties: { note: { type: "string" } } }, "openai/form"),
      { kind: "unsupported" },
    );
  });

  it("carries the persistence an approval field of a mixed form granted", () => {
    const shape = classify({
      type: "object",
      properties: {
        approval: { type: "string", enum: ["once", "session", "always"] },
        note: { type: "string" },
        remind: { type: "string", enum: ["once", "always"] },
      },
      required: ["approval"],
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.deepEqual(shape.form.respond({ approval: "once", note: "x", remind: "always" }), {
      action: "accept",
      content: { approval: "once", note: "x", remind: "always" },
    });
    NodeAssert.deepEqual(shape.form.respond({ approval: "always", note: "x" }), {
      action: "accept",
      content: { approval: "always", note: "x" },
      persist: "always",
    });
  });

  it("carries a persistence toggle a mixed form's person switched on", () => {
    const shape = classify({
      type: "object",
      properties: {
        persist: { type: "boolean", title: "Remember this" },
        note: { type: "string" },
        terminateSession: { type: "boolean" },
      },
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.deepEqual(
      shape.form.respond({ persist: "true", note: "x", terminateSession: "true" }),
      {
        action: "accept",
        content: { persist: true, note: "x", terminateSession: true },
        persist: "always",
      },
    );
    NodeAssert.deepEqual(shape.form.respond({ persist: "false", terminateSession: "true" }), {
      action: "accept",
      content: { persist: false, terminateSession: true },
    });
  });

  it("asks everything else as questions and types the answers by the schema", () => {
    const shape = classify({
      type: "object",
      properties: {
        approach: {
          type: "string",
          oneOf: [
            { const: "fast", title: "Fast and loose" },
            { const: "safe", title: "Slow and safe" },
          ],
          default: "fast",
        },
        tags: { type: "array", items: { type: "string", enum: ["ui", "api"] }, minItems: 1 },
        notify: { type: "boolean" },
        retries: { type: "integer" },
        note: { type: "string" },
      },
      required: ["approach", "tags"],
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.deepEqual(
      shape.form.questions.map((question) => question.id),
      ["approach", "tags", "notify", "retries", "note"],
    );
    NodeAssert.match(shape.form.questions[0]?.question ?? "", /^decision: How should we proceed\?/);
    NodeAssert.equal(shape.form.questions[1]?.multiSelect, true);
    NodeAssert.deepEqual(
      shape.form.respond({
        approach: "safe",
        tags: ["api"],
        notify: "false",
        retries: "4",
        note: "hi",
      }),
      {
        action: "accept",
        content: { approach: "safe", tags: ["api"], notify: false, retries: 4, note: "hi" },
      },
    );
  });

  it("never answers from schema defaults and cancels a withdrawn or incomplete card", () => {
    const shape = classify({
      type: "object",
      properties: {
        approach: {
          type: "string",
          enum: ["fast", "safe"],
          default: "fast",
        },
      },
      required: ["approach"],
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.deepEqual(shape.form.respond({}), { action: "cancel" });
    NodeAssert.deepEqual(shape.form.respond(null), { action: "cancel" });
    NodeAssert.deepEqual(shape.form.respond({ approach: "bogus" }), { action: "cancel" });
  });

  it("does not guess at forms it cannot ask", () => {
    NodeAssert.deepEqual(
      classify({
        type: "object",
        properties: { target: { type: "object" } },
        required: ["target"],
      }),
      { kind: "unsupported" },
    );
  });

  it("puts the server's message on a card whose fields carry their own descriptions", () => {
    const shape = classify({
      type: "object",
      properties: { choice: { type: "string", enum: ["a", "b"], description: "Pick one" } },
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.equal(
      shape.form.questions[0]?.question,
      "decision: How should we proceed?\n\nPick one",
    );
  });
});

describe("awaitRegisteredMcpAnswers", () => {
  const registrations = Effect.sync(() => new Set<string>());

  effectIt.effect("releases a registration interrupted while it publishes", () =>
    Effect.gen(function* () {
      const held = yield* registrations;
      const publishing = yield* Deferred.make<void>();
      const answers = yield* Deferred.make<string>();
      const fiber = yield* awaitRegisteredMcpAnswers({
        register: Effect.sync(() => held.add("card")),
        unregister: Effect.sync(() => held.delete("card")),
        publish: Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Effect.never)),
        wait: Deferred.await(answers),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(publishing);
      NodeAssert.equal(held.has("card"), true);
      yield* Fiber.interrupt(fiber);
      NodeAssert.equal(held.has("card"), false);
    }),
  );

  effectIt.effect("holds the registration until it is answered, then releases it", () =>
    Effect.gen(function* () {
      const held = yield* registrations;
      const registered = yield* Deferred.make<void>();
      const answers = yield* Deferred.make<string>();
      const fiber = yield* awaitRegisteredMcpAnswers({
        register: Effect.sync(() => held.add("card")).pipe(
          Effect.andThen(Deferred.succeed(registered, undefined)),
        ),
        unregister: Effect.sync(() => held.delete("card")),
        publish: Effect.void,
        wait: Deferred.await(answers),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(registered);
      NodeAssert.equal(held.has("card"), true);
      yield* Deferred.succeed(answers, "ok");
      NodeAssert.equal(yield* Fiber.join(fiber), "ok");
      NodeAssert.equal(held.has("card"), false);
    }),
  );
});
