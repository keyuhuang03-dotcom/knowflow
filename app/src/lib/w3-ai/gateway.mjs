// The route keeps one HTTP shape for two explicitly separated stores.
// archive-replay remains the default; live mode must be selected by a Worker-
// controlled environment and can never read an archived AI_REPLAY version.
import * as replay from './store.mjs';
import * as live from './live-store.mjs';

const selected = () => process.env.W3_AI_MODE === 'live-deepseek' ? live : replay;

export const identifier = replay.identifier;
export const validQuestions = replay.validQuestions;
export const openAiStore = () => process.env.W3_AI_MODE === 'live-deepseek' ? live.openLiveAiStore() : replay.openAiStore();
let httpStore;
export const getAiHttpStore = () => httpStore ??= openAiStore();
export function closeAiHttpStore() {
  httpStore?.close();
  httpStore = undefined;
}
export const createJob = (...args) => selected().createJob(...args);
export const jobView = (...args) => selected().jobView(...args);
export const jobHistory = (...args) => selected().jobHistory(...args);
export const reviewJob = (...args) => selected().reviewJob(...args);
export const retryJob = (...args) => selected().retryJob(...args);
