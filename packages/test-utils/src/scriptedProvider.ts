/**
 * The scripted provider for tests (story 9). Re-exports the public values of `@kernel/sim/scripted/*` only; the
 * kernel's tests take the provider from here (AD-7, AD-23 rule 6).
 */
export { isWrong, isWrongFor, parseModelId } from "@kernel/sim/scripted/errorProfile";
export { decisionModel, languageModel, layer, model, providerName } from "@kernel/sim/scripted/provider";
export { exportOf, fixedInterpretation, fixedQuery, keywords, noQuery } from "@kernel/sim/scripted/questions";
export {
  defaultReaders,
  RightAnswerRow,
  RightAnswers,
  ScriptedCase,
  StoredAnswer,
} from "@kernel/sim/scripted/rightAnswers";
export { estimateTokens } from "@kernel/sim/scripted/tokens";
