// 装好后第一次启动：自动把「Commit」视图和底部的「Git Log」面板打开一次，
// 用户不用自己去找（面板不会自己出现）。只做一次，之后听用户的——关掉了就不再弹出来。
// 不依赖 vscode 模块，便于单元测试。

export const WELCOMED_KEY = "welcomed";

export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** 返回这次有没有真的去打开。 */
export async function maybeWelcome(
  state: StateStore,
  enabled: boolean,
  openViews: () => PromiseLike<unknown>,
): Promise<boolean> {
  if (!enabled || state.get<boolean>(WELCOMED_KEY)) return false;
  // 先记下再打开：打开过程中出错也不会下次启动又来一遍
  await state.update(WELCOMED_KEY, true);
  await openViews();
  return true;
}
