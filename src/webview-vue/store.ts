/**
 * Vue 版的状态容器 —— 一个极薄的 `useReducer` 等价物。
 *
 * 为什么这么薄（不引入 Pinia）：
 *   共享层的 `reducer` 已经是**不可变更新**（每次都返回新对象），
 *   所以 Vue 侧只需要一个 `shallowRef` 持有整棵状态树，dispatch 时整体替换引用即可。
 *   这样：
 *     - 不需要 Vue 的深度响应式去代理 `messages` 里成百上千个 block（流式输出时那会明显变卡）；
 *     - reducer 是不可变更新，组件里用 `computed` 选择性订阅即可。
 *
 * 对外只有 `useChat()`：组件拿到 `{ state, dispatch }`，
 * 与 reducer 模型里 `[state, dispatch]` 的用法一致。
 */
import { shallowRef } from "vue";
import { initialState, reducer, type Action, type State } from "../webview-shared/state";

/**
 * 全局唯一的状态引用。
 *
 * 为什么是模块级单例：一个 webview 面板只有一个聊天会话视图；
 * 将来若要支持“同页多会话”，再改成工厂函数即可（组件侧通过注入拿实例）。
 */
const state = shallowRef<State>(initialState);

/**
 * 把一条宿主消息 / 本地动作折叠进状态。
 *
 * @param action 宿主下发的消息，或视图自己产生的动作
 */
export function dispatch(action: Action): void {
  state.value = reducer(state.value, action);
}

/**
 * 组件里获取状态与 dispatch。
 *
 * @returns `state`（只读引用，改值请走 dispatch）与 `dispatch`
 */
export function useChat(): { state: typeof state; dispatch: typeof dispatch } {
  return { state, dispatch };
}