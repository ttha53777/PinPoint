export type Action = "user.created" | "user.deleted";

export function emit(action: Action, payload: unknown): void {
  void action;
  void payload;
}

export function on(action: Action, handler: () => void): void {
  void action;
  void handler;
}
