/** For useSyncExternalStore over a value that never changes after load: the store only tells server and browser apart. */
export const subscribeNever = () => () => {}
