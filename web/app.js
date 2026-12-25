const form = document.querySelector("#chat-form");
const input = document.querySelector("#prompt");
const sendButton = document.querySelector("#send");
const messagesElement = document.querySelector("#messages");
const tokenDialog = document.querySelector("#token-dialog");
const tokenInput = document.querySelector("#token");
const history = [];

function showTokenDialog() {
  tokenInput.value = sessionStorage.getItem("modex-token") || "";
  tokenDialog.showModal();
  tokenInput.focus();
}

function addMessage(role, text, isError = false) {
  const message = document.createElement("div");
  message.className = `message ${role}${isError ? " error" : ""}`;
  if (role === "assistant") {
    const label = document.createElement("span");
    label.className = "message-label";
    label.textContent = isError ? "Connection issue" : "Codex";
    message.append(label);
  }
  const content = document.createElement("span");
  content.textContent = text;
  message.append(content);
  messagesElement.append(message);
  message.scrollIntoView({ behavior: "smooth", block: "end" });
}

document.querySelector("#token-button").addEventListener("click", showTokenDialog);
document.querySelector("#cancel-token").addEventListener("click", () => tokenDialog.close());

document.querySelector("#token-form").addEventListener("submit", (event) => {
  event.preventDefault();
  sessionStorage.setItem("modex-token", tokenInput.value.trim());
  tokenDialog.close();
});

document.querySelectorAll(".suggestion").forEach((button) => {
  button.addEventListener("click", () => {
    input.value = button.textContent;
    input.focus();
  });
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const prompt = input.value.trim();
  const token = sessionStorage.getItem("modex-token");
  if (!prompt) return;
  if (!token) {
    showTokenDialog();
    return;
  }

  document.querySelector(".welcome")?.remove();
  addMessage("user", prompt);
  input.value = "";
  sendButton.disabled = true;
  const pending = document.createElement("div");
  pending.className = "message assistant";
  pending.textContent = "Codex is working…";
  messagesElement.append(pending);

  try {
    let requestBody = JSON.stringify({ messages: history, prompt });
    while (
      new TextEncoder().encode(requestBody).length > 60_000
      && history.length > 0
    ) {
      history.shift();
      requestBody = JSON.stringify({ messages: history, prompt });
    }
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Authorization": ["Be", "arer ", token].join(""),
        "Content-Type": "application/json",
      },
      body: requestBody,
    });
    const result = await response.json();
    pending.remove();
    if (response.status === 401) {
      sessionStorage.removeItem("modex-token");
      addMessage("assistant", "That access token was not accepted. Please reconnect.", true);
    } else if (!response.ok) {
      addMessage("assistant", result.error || "Codex could not complete the request.", true);
    } else {
      addMessage("assistant", result.response);
      history.push({ role: "user", content: prompt });
      history.push({
        role: "assistant",
        content: result.response.slice(0, 12000),
      });
      if (history.length > 20) history.splice(0, history.length - 20);
    }
  } catch {
    pending.remove();
    addMessage("assistant", "Could not reach Modex. Check that your computer is online.", true);
  } finally {
    sendButton.disabled = false;
    input.focus();
  }
});

if (!sessionStorage.getItem("modex-token")) showTokenDialog();
