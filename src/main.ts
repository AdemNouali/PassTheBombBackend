function InitModule(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  initializer: nkruntime.Initializer,
) {
    initializer.registerRpc("rpcHealthcheck", rpcHealthcheck);
  logger.info("Initializing module hahahahhahahah");
}
