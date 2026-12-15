// vf-custom:gsap-local-1. Install only before a Hyperframes composition navigates.
// Chrome filters these URLs itself. Unrelated requests stay on the normal network path.
const vfGsapBody = "__VF_VERIFIED_GSAP_BODY__";
const vfGsapUrls = [
  "https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js",
  "https://cdn.jsdelivr.net/npm/gsap@3.15.1/dist/gsap.min.js"
];

async function vfLocalGsap(page) {
  let session;
  try {
    session = await page.createCDPSession();
    session.on("Fetch.requestPaused", async ({requestId, request, resourceType}) => {
      if (resourceType === "Script" && request.method === "GET" && vfGsapUrls.includes(request.url)) {
        try {
          await session.send("Fetch.fulfillRequest", {
            requestId, responseCode: 200,
            responseHeaders: [
              {name: "Content-Type", value: "application/javascript; charset=utf-8"},
              {name: "Access-Control-Allow-Origin", value: "*"}
            ],
            body: vfGsapBody
          });
          return;
        } catch {
          // A closing page can cancel the request. Otherwise preserve the native path.
        }
      }
      await session.send("Fetch.continueRequest", {requestId}).catch(() => {});
    });
    await session.send("Fetch.enable", {
      patterns: vfGsapUrls.map(urlPattern => ({urlPattern, resourceType: "Script", requestStage: "Request"}))
    });
  } catch {
    if (session) await session.detach().catch(() => {});
    console.warn("[vf-custom] GSAP local interception unavailable; keeping native loading");
  }
}
