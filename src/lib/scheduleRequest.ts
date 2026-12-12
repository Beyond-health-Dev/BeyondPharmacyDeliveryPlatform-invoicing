// Retry only a server-issued same-day confirmation. The first transaction
// rolled back, so dismissing this question leaves every hold in place.
export async function scheduleRequest(
  url: string,
  options: RequestInit,
  confirm: (opts: { message: string }) => Promise<boolean>,
) {
  const res = await fetch(url, options);
  const info = await res
    .clone()
    .json()
    .catch(() => null);
  if (res.status === 409 && info?.confirmTarget) {
    if (!(await confirm({ message: "Restore today’s delivery to " + info.confirmTarget + "?" })))
      return new Response(null, { status: 204 });
    return scheduleRequest(
      url,
      {
        ...options,
        body: JSON.stringify({
          ...JSON.parse(String(options.body || "{}")),
          confirmTarget: info.confirmTarget,
        }),
      },
      confirm,
    );
  }
  if (info?.pending || info?.warning)
    await confirm({
      message:
        info.warning ??
        "Contact the driver or Anchor to confirm return. Review outstanding holds in Activity.",
    });
  return res;
}
