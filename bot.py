"""Example bot for TelteMedia. Needs only Python 3.8 or newer, nothing to install.

1. In TelteMedia: Menu -> My bots -> New bot. Copy the token, the server address and the public key.
2. Put them into the environment variables TELTE_URL, TELTE_KEY and TELTE_TOKEN,
   or type them between the quotes below. Never publish a file that contains your token.
3. Run:  python bot.py
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

URL = os.environ.get("TELTE_URL", "")      # server address, https://....supabase.co
KEY = os.environ.get("TELTE_KEY", "")      # public key of the site
TOKEN = os.environ.get("TELTE_TOKEN", "")  # secret token of your bot


class BotError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def call(method, **params):
    """Calls one method of the bot interface and returns its result."""
    request = urllib.request.Request(
        URL.rstrip("/") + "/rest/v1/rpc/" + method,
        data=json.dumps(dict(params, p_token=TOKEN)).encode(),
        headers={"apikey": KEY, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            body = response.read()
    except urllib.error.HTTPError as error:
        try:
            message = json.loads(error.read()).get("message") or str(error)
        except (ValueError, AttributeError):
            message = str(error)
        raise BotError(message, error.code) from None
    return json.loads(body) if body else None


def send(chat_id, text, reply_to=None):
    return call("bot_send", p_chat=chat_id, p_text=text[:4000], p_reply=reply_to)


# ---------- your bot starts here ----------
COMMANDS = [
    {"command": "start", "description": "say hello"},
    {"command": "echo", "description": "repeat your words"},
    {"command": "time", "description": "time on the bot's computer"},
]


def answer(update):
    """Returns the text to reply with, or None to stay silent."""
    words = update["text"].split(maxsplit=1)
    if not words:
        return None
    command = words[0].split("@")[0].lower()  # "/echo@my_bot" -> "/echo"
    rest = words[1] if len(words) > 1 else ""
    name = update["from"]["nickname"]
    if command == "/start":
        return f"Hello, {name}! Try /echo or /time."
    if command == "/echo":
        return rest or "Write something after /echo."
    if command == "/time":
        return time.strftime("%H:%M:%S")
    if update["chat_type"] == "private":
        return "I do not know that. Try /start."
    return None
# ---------- your bot ends here ----------


def main():
    if not (URL and KEY and TOKEN):
        sys.exit("Fill in TELTE_URL, TELTE_KEY and TELTE_TOKEN (see the top of this file).")
    try:
        me = call("bot_me")
        call("bot_set_commands", p_commands=COMMANDS)
    except (BotError, OSError) as error:
        sys.exit(f"Could not start: {error}")
    print(f"@{me['username']} is running. Press Ctrl+C to stop.")
    done = []       # handled updates that the server has not been told about yet
    handled = set()  # so that nothing is answered twice
    pause = 3
    while True:
        try:
            updates = call("bot_get_updates", p_done=done)
            done = []
            for update in updates:
                number = update["update_id"]
                if number not in handled:
                    try:
                        text = answer(update)
                        if text:
                            send(update["chat_id"], text, update["message_id"])
                    except BotError as error:
                        if error.status == 429 or "Too many" in str(error):
                            raise  # try this one again later
                        print("Could not answer:", error)
                    except Exception as error:  # a mistake in answer() must not stop the bot
                        print("Error in answer():", repr(error))
                    handled.add(number)
                done.append(number)
            # Ask often while people are writing, rarely when it is quiet. This saves traffic.
            pause = 3 if updates else min(pause + 1, 15)
        except BotError as error:
            if "Wrong bot token" in str(error):
                sys.exit("The token is wrong or was replaced. Get a new one in My bots.")
            print("Server says:", error)
            pause = 15
        except (OSError, ValueError) as error:
            print("No connection:", error)
            pause = 15
        time.sleep(pause)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nStopped.")
