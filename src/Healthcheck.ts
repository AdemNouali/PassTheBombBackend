function rpcHealthcheck(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  logger.info("Healthcheck RPC called with payload: " + payload);
  return JSON.stringify({ success: true });
}
