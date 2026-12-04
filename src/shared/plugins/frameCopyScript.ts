/**
 * Trusted bridge code for text a card's author marked to be copied and sent,
 * such as an email (docs/card-authoring.md, "Text to copy and send"), spliced
 * into `FRAME_BRIDGE_SCRIPT`. `decorateCopies()` draws a Copy button at the
 * start of each `[data-inf-copy]` block once the host says it copies and
 * hands the button's words (`caps.copy`), so a surface that copies nothing
 * draws no button. A press, by pointer or key, selects the block's words
 * after the button and posts `copy`; the host runs the window's own copy
 * command on that selection, as a person's copy key would, and answers
 * `copied`, when the button says so for FRAME_COPIED_MS. The words stay selected,
 * showing what went to the clipboard.
 *
 * That copy carries the words and their bare markup, never the card's look:
 * Chromium's own copy writes the theme's colors and fonts onto every element,
 * so an email pasted from the dark theme would keep its grey on a white page.
 *
 * The button holds both words in one grid cell, the one not shown hidden, so
 * it keeps one width and the block's words never move when it changes.
 */

/** How long a pressed Copy button says Copied. */
export const FRAME_COPIED_MS = 1500;

/**
 * Elements that hold no button of their own: void and replaced elements, and
 * controls a button may not sit in.
 */
const NO_COPY_BUTTON =
  "input,textarea,select,option,button,a,img,svg,video,audio,canvas,iframe,object,embed,picture,br,hr";

export const FRAME_COPY_SCRIPT = `  var copying = { button: null, timer: null };
  var copyWord = function (button, done) {
    if (done) button.setAttribute("data-inf-copied", "");
    else button.removeAttribute("data-inf-copied");
  };
  var decorateCopies = function () {
    if (!caps.copy || !document.body) return;
    var blocks = document.querySelectorAll("[data-inf-copy]:not([data-inf-copy-ready])");
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (block.matches(${JSON.stringify(NO_COPY_BUTTON)})) continue;
      block.setAttribute("data-inf-copy-ready", "");
      var button = document.createElement("button");
      button.type = "button";
      button.setAttribute("data-inf-copy-button", "");
      var label = document.createElement("span");
      label.setAttribute("data-inf-copy-label", "");
      label.textContent = caps.copy.label;
      var done = document.createElement("span");
      done.setAttribute("data-inf-copy-done", "");
      done.textContent = caps.copy.copied;
      button.appendChild(label);
      button.appendChild(done);
      listen.call(button, "click", function (event) {
        var pressed = event.currentTarget;
        var at = pressed.parentElement;
        if (!at || !at.hasAttribute("data-inf-copy")) return;
        // The block's words after its button: the button's own word stays off the clipboard.
        var words = document.createRange();
        words.setStartAfter(pressed);
        words.setEnd(at, at.childNodes.length);
        var selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(words);
        if (copying.button && copying.button !== pressed) copyWord(copying.button, false);
        clearTimeout(copying.timer);
        copying.button = pressed;
        post({ type: "copy" });
      });
      block.insertBefore(button, block.firstChild);
    }
  };
  listen.call(document, "copy", function (event) {
    if (!copying.button || document.activeElement !== copying.button || !event.clipboardData) return;
    var selection = getSelection();
    if (!selection || !selection.rangeCount) return;
    var markup = document.createElement("div");
    markup.appendChild(selection.getRangeAt(0).cloneContents());
    event.clipboardData.setData("text/plain", selection.toString());
    event.clipboardData.setData("text/html", markup.innerHTML);
    event.preventDefault();
  });
  var copied = function () {
    var button = copying.button;
    if (!button || !button.isConnected) return;
    copyWord(button, true);
    clearTimeout(copying.timer);
    copying.timer = setTimeout(function () { copyWord(button, false); }, ${FRAME_COPIED_MS});
  };
`;
