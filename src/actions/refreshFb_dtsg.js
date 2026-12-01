"use strict";

const utils = require("../utils");
var log = require("npmlog");

// The fb_dtsg token used to ship as a hidden form field on m.facebook.com.
// That host now redirects to a generic error page, and current pages carry
// the token in their JSON bootstrap data instead. Try every known shape.
function extractFbDtsg(html) {
  if (!html) return null;
  const legacy = utils.getFrom(html, 'name="fb_dtsg" value="', '"');
  if (legacy) return legacy;
  const patterns = [
    /"dtsg":\{"token":"([^"]+)"/,
    /DTSGInitialData",\[\],\{"token":"([^"]+)"/,
    /"fb_dtsg":"([^"]+)"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}

// jazoest is derived from the token: "2" followed by the sum of the
// token's char codes (the same derivation the web client applies).
function deriveJazoest(fb_dtsg) {
  let sum = 0;
  for (let i = 0; i < fb_dtsg.length; i++) sum += fb_dtsg.charCodeAt(i);
  return "2" + sum;
}

module.exports = function (defaultFuncs, api, ctx) {
 /**
   * Refreshes the fb_dtsg and jazoest values.
   * @param {Function} callback
   * @returns {Promise}
   * @description if you don't update the value of fb_dtsg and jazoest for a long time an error "Please try closing and re-opening your browser window" will appear
   * @description you should refresh it every 48h or less
   */
  return function refreshFb_dtsg(obj, callback) {
    let resolveFunc = function () {};
    let rejectFunc = function () {};
    const returnPromise = new Promise(function (resolve, reject) {
      resolveFunc = resolve;
      rejectFunc = reject;
    });

    if (
      utils.getType(obj) === "Function" ||
      utils.getType(obj) === "AsyncFunction"
    ) {
      callback = obj;
      obj = {};
    }

    if (!obj) {
      obj = {};
    }

    if (utils.getType(obj) !== "Object") {
      throw new Error(
        "the first parameter must be an object or a callback function",
      );
    }

    if (!callback) {
      callback = function (err, friendList) {
        if (err) {
          return rejectFunc(err);
        }
        resolveFunc(friendList);
      };
    }

    if (Object.keys(obj).length == 0) {
      utils
        .get("https://www.facebook.com/", ctx.jar, null, ctx.globalOptions, {
          noRef: true,
          // The homepage is only served to full browser-style navigation
          // requests; anything else gets an empty body back.
          requestKind: "navigation",
        })
        .then(function (resData) {
          const html = resData.body;
          const fb_dtsg = extractFbDtsg(html);
          let jazoest = utils.getFrom(html, 'name="jazoest" value="', '"');
          if (!jazoest && fb_dtsg) jazoest = deriveJazoest(fb_dtsg);
          if (!fb_dtsg) {
            if (process.env.FCA_DTSG_DEBUG) {
              require("fs").writeFileSync(process.env.FCA_DTSG_DEBUG, html || "");
            }
            throw new Error(
              "Could not find fb_dtsg in HTML after requesting https://www.facebook.com/",
            );
          }
          ctx.fb_dtsg = fb_dtsg;
          ctx.jazoest = jazoest;
          callback(null, {
            data: {
              fb_dtsg: fb_dtsg,
              jazoest: jazoest,
            },
            message: "refreshed fb_dtsg and jazoest",
          });
        })
        .catch(function (err) {
          log.error("refreshFb_dtsg", err);
          return callback(err);
        });
    } else {
      Object.keys(obj).forEach(function (key) {
        ctx[key] = obj[key];
      });
      callback(null, {
        data: obj,
        message: "refreshed " + Object.keys(obj).join(", "),
      });
    }

    return returnPromise;
  };
};
