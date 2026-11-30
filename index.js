// DataNodes / XFileSharing 类落地页解析器
// 思路：用 Gopeed 自带的 WebView（真实浏览器内核）打开落地页，
//       过掉 Cloudflare 的 JS 校验，在页面内完成「提交表单 → 等待 → 再提交」，
//       拿到真实文件地址和 Cookie，再把这两样交给 Gopeed 下载。
// 日志：X:\gopeed\storage\logs\extension.log

gopeed.events.onResolve(async function (ctx) {
  var url = ctx.req.url;
  gopeed.logger.info("[dn] 开始解析: " + url);

  if (!gopeed.runtime || !gopeed.runtime.webview || !gopeed.runtime.webview.isAvailable()) {
    throw new MessageError("当前平台不支持 webview，无法解析落地页");
  }

  var timeoutMs = 60000;
  var headless = true;
  try {
    if (gopeed.settings && typeof gopeed.settings.timeoutMs === "number") timeoutMs = gopeed.settings.timeoutMs;
    if (gopeed.settings && typeof gopeed.settings.headless === "boolean") headless = gopeed.settings.headless;
  } catch (e) {}

  var page = await gopeed.runtime.webview.open({
    headless: headless,
    title: "解析下载页",
    width: 1280,
    height: 900,
  });

  var result;
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeoutMs: timeoutMs });

    // 全部流程放在页面里跑：页面内 fetch 会带上浏览器的 Cookie，
    // 所以 Cloudflare 的 cf_clearance 自然生效。
    result = await page.execute(function (budget) {
      var logs = [];
      var sleep = function (ms) {
        return new Promise(function (r) {
          setTimeout(r, ms);
        });
      };

      return (async function () {
        var deadline = Date.now() + budget;

        // ---- 1. 等「免费下载」按钮从 disabled 变成可点 ----
        var btn = null;
        var waited = 0;
        while (Date.now() < deadline) {
          btn = document.querySelector('button[name="method_free"], #method_free');
          if (btn && !btn.disabled) break;
          await sleep(400);
          waited += 400;
        }
        logs.push("wait-button " + waited + "ms");
        if (!btn || btn.disabled) {
          return { ok: false, step: "wait-button", logs: logs, title: document.title };
        }

        var form = btn.form || document.querySelector("#downloadForm");
        if (!form) return { ok: false, step: "find-form", logs: logs };

        // ---- 2. 提交第一页表单，拿到第二页 HTML ----
        var fd1 = new URLSearchParams();
        var els = form.querySelectorAll("input[name]");
        for (var i = 0; i < els.length; i++) fd1.append(els[i].name, els[i].value || "");
        fd1.append("method_free", btn.value || "Free Download >>");

        var resp = await fetch(location.href, {
          method: "POST",
          body: fd1,
          credentials: "include",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        });
        var ct1 = resp.headers.get("content-type") || "";
        logs.push("step1 status=" + resp.status + " ct=" + ct1);

        // 如果第一步就直接给了文件，那就是它了
        if (ct1.indexOf("text/html") < 0) {
          return {
            ok: true,
            finalUrl: location.href,
            contentType: ct1,
            contentDisposition: resp.headers.get("content-disposition") || "",
            logs: logs,
          };
        }

        var html = await resp.text();
        logs.push("step2-html len=" + html.length);

        // ---- 3. 解析第二页里的 download2 表单 ----
        var doc = new DOMParser().parseFromString(html, "text/html");
        var forms = doc.querySelectorAll("form");
        var f2 = null;
        for (var j = 0; j < forms.length; j++) {
          var op = forms[j].querySelector('input[name="op"]');
          if (op && /download\d/.test(op.value)) {
            f2 = forms[j];
            if (op.value === "download2") break;
          }
        }

        // 倒计时：第二页里通常有个「等待 N 秒」
        var m = html.match(/(\d+)\s*(?:seconds?|秒)/i);
        if (m) {
          var sec = parseInt(m[1], 10);
          if (sec > 0 && sec <= 60) {
            logs.push("countdown " + sec + "s");
            await sleep(sec * 1000 + 1500);
          }
        }

        if (!f2) {
          // 没有表单，试直接找页面里的直链
          var links = doc.querySelectorAll("a[href]");
          for (var k = 0; k < links.length; k++) {
            var href = links[k].getAttribute("href") || "";
            if (/\.(rar|exe|zip|7z|bin|iso|part\d+)\b/i.test(href)) {
              logs.push("fallback-link " + href.slice(0, 120));
              return { ok: true, finalUrl: new URL(href, location.href).href, logs: logs };
            }
          }
          return { ok: false, step: "find-form2", logs: logs, snippet: html.slice(0, 400) };
        }

        var fd2 = new URLSearchParams();
        var e2 = f2.querySelectorAll("input[name]");
        for (var n = 0; n < e2.length; n++) fd2.append(e2[n].name, e2[n].value || "");
        var action = new URL(f2.getAttribute("action") || location.href, location.href).href;

        // ---- 4. 提交 download2：只读响应头，拿重定向后的真实地址，不下载正文 ----
        var ctrl = new AbortController();
        var r2 = await fetch(action, {
          method: "POST",
          body: fd2,
          credentials: "include",
          redirect: "follow",
          signal: ctrl.signal,
        });
        var finalUrl = r2.url || action;
        var ct2 = r2.headers.get("content-type") || "";
        var cd2 = r2.headers.get("content-disposition") || "";
        var len2 = r2.headers.get("content-length") || "";
        ctrl.abort();
        logs.push("step3 status=" + r2.status + " ct=" + ct2 + " len=" + len2);

        if (ct2.indexOf("text/html") >= 0 && !cd2) {
          var html3 = "";
          try {
            html3 = await (await fetch(action, { method: "POST", body: fd2, credentials: "include" })).text();
          } catch (e) {}
          return { ok: false, step: "step3-html", logs: logs, snippet: String(html3).slice(0, 400) };
        }

        return {
          ok: true,
          finalUrl: finalUrl,
          contentType: ct2,
          contentDisposition: cd2,
          contentLength: len2,
          logs: logs,
        };
      })();
    }, timeoutMs);

    gopeed.logger.info("[dn] 页面返回: " + JSON.stringify(result));
  } finally {
    try {
      await page.close();
    } catch (e) {}
  }

  if (!result || !result.ok) {
    throw new MessageError(
      "解析失败: " + JSON.stringify(result || {}).slice(0, 600),
    );
  }

  // 取 Cookie，让 Gopeed 带着同一会话去下文件（这就是 IDM 的做法）
  var cookieHeader = "";
  try {
    var cookies = await page.getCookies();
    if (cookies && cookies.length) {
      cookieHeader = cookies
        .map(function (c) {
          return c.name + "=" + c.value;
        })
        .join("; ");
    }
  } catch (e) {
    gopeed.logger.warn("[dn] 取 cookie 失败: " + e);
  }

  var fileName = "";
  try {
    var cd = result.contentDisposition || "";
    var mm = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
    if (mm) fileName = decodeURIComponent(mm[1]);
    if (!fileName) {
      var u = new URL(result.finalUrl);
      fileName = decodeURIComponent(u.pathname.split("/").pop() || "");
    }
  } catch (e) {}

  if (!fileName) throw new MessageError("解析出了地址但没拿到文件名");

  var header = {};
  if (cookieHeader) header["Cookie"] = cookieHeader;
  header["Referer"] = url;
  header["User-Agent"] =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  gopeed.logger.info("[dn] 成功: " + fileName + " <- " + result.finalUrl);

  ctx.res = {
    name: fileName,
    files: [
      {
        name: fileName,
        req: {
          url: result.finalUrl,
          header: header,
        },
      },
    ],
  };
});
