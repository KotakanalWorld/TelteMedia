// Opened over plain http (for example from an old e-mail link)? Go to the same page over https before anything else runs.
// The sign-in code in the address stays intact, and the browser storage of the https page is the one that started the sign-up.
(function () {
  "use strict";
  var h = location.hostname;
  if (location.protocol === "http:" && h !== "localhost" && h !== "127.0.0.1" && h !== "[::1]") {
    location.replace("https://" + location.host + location.pathname + location.search + location.hash);
  }
})();
