/**
 * The sign-in page (story 66, REQ-244, AD-17), mockup 00: ready, fields missing, refused, signing in, server not
 * reached, session ended; sign-ins paused (story 97, REQ-582). Shaped after the template's `page/signIn.ts`.
 *
 * The page issues `SignIn` itself, so a refusal or a transport failure stays on the page with the typed name kept. The
 * root learns only `SignedIn`, with the session the server answered: the role and the name come from that answer,
 * never from the form (AD-17).
 *
 * The field is "Name": the API's payload is `{ name, password }` and seeded accounts are names. The password is a
 * `Redacted` in the Model, in every message and in the Command's args; it is unwrapped only to fill its `<input>`. A
 * refusal shows one sentence for both fields, so neither is confirmed, and clears the password. A throttled sign-in
 * (429) says that sign-ins are paused and when to try again, in the same sentence for every name.
 */
import { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { Option, Redacted, Schema } from "effect";
import { UiSchema, Validation } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button, Field, Fieldset, Input } from "effect/ui/kit";
import { Failure, failureCopy } from "../api/failure.js";
import { SignIn, sessionMessageFields } from "../session.js";
import { banner, brand } from "../ui/shell.js";

// MODEL

const Secret = Schema.Redacted(Schema.String);

/** The fields and their messages. Nothing shows before a submit is tried (the default mode). */
export const SignInForm = Validation.make({
  name: { required: "Enter your name." },
  password: { value: Secret, required: "Enter your password." },
});

export const SignInStatus = UiSchema.TaggedEnum({
  Ready: {},
  Submitting: {},
  /** The server answered that the name and password match no account. */
  Refused: {},
  /** The server paused sign-ins: in about `minutes` it takes one again; `null` when it did not say. */
  Paused: { minutes: Schema.NullOr(Schema.Int) },
  /** The server could not be asked, or did not answer as expected. */
  Failed: { failure: Failure },
});
export type SignInStatus = typeof SignInStatus.Type;

export const SignInModel = Schema.Struct({ form: SignInForm.State, status: SignInStatus });
export type SignInModel = typeof SignInModel.Type;

const emptyPassword = Redacted.make("");

const initialSignIn = (): SignInModel => ({
  form: SignInForm.init({ name: "", password: emptyPassword }),
  status: SignInStatus.Ready(),
});

// MESSAGES

export const SignInMessage = UiSchema.TaggedEnum({
  ...sessionMessageFields,
  ChangedName: { value: Schema.String },
  ChangedPassword: { value: Secret },
  SubmittedForm: {},
  ClickedTryAgain: {},
});
export type SignInMessage = typeof SignInMessage.Type;

/** What the page tells the root: the server accepted the credentials and sent this session. */
export const SignInEvents = UiSchema.TaggedEnum({ SignedIn: { session: SessionExport } });

// UPDATE

/** The password emptied and not edited, so it shows no "Enter your password." until the next submit. */
const withoutPassword = (form: SignInModel["form"]): SignInModel["form"] => ({
  ...form,
  values: { ...form.values, password: emptyPassword },
  submitted: false,
  edited: form.edited.filter((name) => name !== "password"),
  touched: form.touched.filter((name) => name !== "password"),
});

/** Typing after a refusal answers it: the banner goes. */
const clearRefusal = (status: SignInStatus): SignInStatus =>
  status._tag === "Refused" ? SignInStatus.Ready() : status;

/** One sentence: the reason and when to try again (EXPERIENCE.md, "Refused by a rule"). */
export const pausedCopy = (minutes: number | null): string =>
  minutes === null
    ? "Sign-ins are paused after too many failed tries; try again later."
    : `Sign-ins are paused after too many failed tries; try again in about ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;

/** The copy of a failure that is not a refusal. "Offline" is the mockup's sentence. */
const failedCopy = (failure: Failure): string =>
  failure._tag === "Offline" ? "The server could not be reached." : failureCopy(failure);

// VIEW

const firstError = (field: Validation.Field<unknown>): Option.Option<string> =>
  field._tag === "Invalid" ? Option.some(field.errors[0]) : Option.none();

type TextFieldOptions = Readonly<{
  key: string;
  label: string;
  value: string;
  type: "text" | "password";
  autocomplete: string;
  onInput: (value: string) => SignInMessage;
  maybeError: Option.Option<string>;
}>;

/** `.field`: kit `Field` (label, ids, `aria-invalid`, the error as an alert) around kit `Input`. */
const textField = (h: Html.H<SignInMessage>, options: TextFieldOptions) =>
  Field(h, {
    key: options.key,
    props: { invalid: Option.isSome(options.maybeError) },
    view: (field) =>
      field.root(h.div.class("field")).children(
        field.label(h.label.class("field-label")).children(options.label),
        Input(h, {
          element: field.control(
            h.input.attrs({
              type: options.type,
              autocomplete: options.autocomplete,
              ...(options.type === "text" ? { autocapitalize: "none", spellcheck: "false" } : {}),
            }),
          ),
          props: { value: options.value },
          onUpdate: ({ value }) => options.onInput(value),
        }).class("input"),
        Option.match(options.maybeError, {
          onNone: () => undefined,
          onSome: (error) => field.error(h.p.class("field-error"))?.children(error),
        }),
      ),
  });

const statusBanner = (h: Html.H<SignInMessage>, status: SignInStatus, ended: boolean) => {
  switch (status._tag) {
    case "Refused":
      return banner(h, {
        tone: "reject",
        icon: "alert",
        role: "alert",
        text: "That name and password do not match an account.",
      });
    case "Paused":
      return banner(h, { tone: "reject", icon: "clock", role: "alert", text: pausedCopy(status.minutes) });
    case "Failed":
      return banner(h, {
        tone: "reject",
        icon: "alert",
        role: "alert",
        text: failedCopy(status.failure),
        action: { label: "Try again", onPress: SignInMessage.ClickedTryAgain() },
      });
    case "Ready":
      return ended
        ? banner(h, {
            tone: "neutral",
            icon: "clock",
            role: "status",
            text: "Your session ended. Sign in again to continue.",
          })
        : null;
    case "Submitting":
      return null;
  }
};

// COMPONENT

/**
 * The page without its Command's Layer. The root provides `SignIn` over the app's client; a test provides it over a
 * fake server. `ended`: the person was sent here because their session ended.
 */
export const SignInPage = Html.component({
  name: "SignInPage",
  props: Schema.Struct({ ended: Schema.Boolean }),
  model: SignInModel,
  message: SignInMessage,
  events: SignInEvents,
}).make({
  init: initialSignIn,
  update: ($, message) => {
    const submit = (form: SignInModel["form"]) =>
      Option.match(SignInForm.validate(form).value, {
        onNone: () => $.evolve({ form: () => form }),
        // Commands run concurrently, so a second submit while one is pending is ignored.
        onSome: ({ name, password }) =>
          $.model.status._tag === "Submitting"
            ? $.model
            : $.evolve({ form: () => form, status: SignInStatus.Submitting() }).run(SignIn.make({ name, password })),
      });
    return SignInMessage.match(message, {
      ChangedName: ({ value }) =>
        $.evolve({ form: (form) => SignInForm.change(form, "name", value), status: clearRefusal }),
      ChangedPassword: ({ value }) =>
        $.evolve({ form: (form) => SignInForm.change(form, "password", value), status: clearRefusal }),
      SubmittedForm: () => submit(SignInForm.submit($.model.form)),
      ClickedTryAgain: () => submit($.model.form),
      SucceededSignIn: ({ session }) =>
        $.evolve({ form: withoutPassword, status: SignInStatus.Ready() }).emit(SignInEvents.SignedIn({ session })),
      FailedSignIn: ({ reason }) =>
        reason === "refused"
          ? $.evolve({ form: withoutPassword, status: SignInStatus.Refused() })
          : reason._tag === "Paused"
            ? $.evolve({ form: withoutPassword, status: SignInStatus.Paused({ minutes: reason.minutes }) })
            : $.evolve({ status: SignInStatus.Failed({ failure: reason }) }),
      // The root's: this page never issues them.
      SucceededFetchSession: () => $.model,
      FailedFetchSession: () => $.model,
      CompletedSignOut: () => $.model,
      FailedSignOut: () => $.model,
    });
  },
  view: (h, model) => {
    const { fields } = SignInForm.validate(model.form);
    const submitting = model.status._tag === "Submitting";
    return h.main.class("signin").children(
      h.div.class("signin-panel").children(
        h.div.class("signin-brand").children(brand(h), h.span.class("muted").children("agent kernel")),
        h.h1.class("view-title").children("Sign in"),
        statusBanner(h, model.status, h.props.ended),
        h.form
          .class("fieldset")
          .attr("novalidate", "")
          .attr("aria-label", "Sign in")
          .attr("aria-busy", submitting ? "true" : "false")
          .on("submit", SignInMessage.SubmittedForm())
          .children(
            Fieldset(h, {
              props: { disabled: submitting },
              view: (parts) =>
                parts.root(h.fieldset.class("fieldset")).children(
                  textField(h, {
                    key: "name",
                    label: "Name",
                    type: "text",
                    autocomplete: "username",
                    value: fields.name.value,
                    onInput: (value) => SignInMessage.ChangedName({ value }),
                    maybeError: firstError(fields.name),
                  }),
                  textField(h, {
                    key: "password",
                    label: "Password",
                    type: "password",
                    autocomplete: "current-password",
                    value: Redacted.value(fields.password.value),
                    onInput: (value) => SignInMessage.ChangedPassword({ value: Redacted.make(value) }),
                    maybeError: firstError(fields.password),
                  }),
                  Button(h, { props: { type: "submit", disabled: submitting } })
                    .class("btn btn--lg btn--block")
                    .children(submitting ? "Signing in" : "Sign in"),
                ),
            }),
          ),
        h.p
          .class("small muted")
          .children("Accounts are seeded for this proof of concept. There is no sign-up and no password reset."),
      ),
    );
  },
});
