function InitModule(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  initializer: nkruntime.Initializer,
) {
    initializer.registerRpc("rpcHealthcheck", rpcHealthcheck);
    initializer.registerRpc("rpcCreateMatch", rpcCreateMatch);

    initializer.registerMatch("bomb_realtime_match", {
        matchInit,
        matchJoinAttempt,
        matchJoin,
        matchLeave,
        matchLoop,
        matchTerminate,
        matchSignal,
    });

    logger.info("Pass The Bomb module initialized");
}
