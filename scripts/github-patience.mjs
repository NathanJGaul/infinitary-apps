/**
 * How a release or batch step's GitHub reads wait out GitHub not answering:
 * 30 seconds between tries, for up to 30 minutes a read, the patience of the
 * phone job's reads (scripts/phone-order.ts), since GitHub has answered server
 * errors for over twenty minutes during its own incidents.
 */
const GITHUB_PATIENCE = { pauseMs: 30_000, patienceMs: 30 * 60_000 };

/** A server error, a timeout or GitHub asking to slow down: none of them is an answer about what was read. */
const notAnswering = (status) => status >= 500 || status === 408 || status === 429;

/**
 * Make every read an actions/github-script step's client sends wait out GitHub
 * not answering, each wait named in the log, until the read's patience runs
 * out. github-script sends each request once unless its `retries` input is set,
 * and then waits only seconds, so one 502 during a GitHub incident failed an
 * alpha's resolve job (release run 47240127936). Octokit reports a lost
 * connection as status 500, so that is waited out too. Any other answer, such
 * as a 404, fails at once, and a write is sent once: a server error does not
 * say whether GitHub took it.
 */
export function waitOutGitHub(
  github,
  {
    patience = GITHUB_PATIENCE,
    pause = (ms) => new Promise((done) => setTimeout(done, ms)),
    now = Date.now,
    log = (line) => console.log(line),
  } = {},
) {
  github.hook.wrap("request", async (request, options) => {
    const read = options.method === "GET" || options.method === "HEAD";
    const started = now();
    for (;;) {
      try {
        return await request(options);
      } catch (error) {
        if (!read || !notAnswering(error?.status)) throw error;
        const what = `${options.method} ${error.request?.url ?? options.url}`;
        const elapsed = now() - started;
        const waited = Math.round(elapsed / 1000);
        if (elapsed >= patience.patienceMs)
          throw new Error(`GitHub still gave HTTP ${error.status} for ${what} after ${waited}s of waiting; it is not answering.`, { cause: error });
        log(`GitHub gave HTTP ${error.status} for ${what} after ${waited}s; it is not answering, so the read is tried again in ${patience.pauseMs / 1000}s.`);
        await pause(patience.pauseMs);
      }
    }
  });
}
