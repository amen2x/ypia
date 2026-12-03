// Game picker: greet the player and let Gemini start on today's trivia while she chooses.
const player = Games.requirePlayer(document.getElementById("app"));
if (player) {
  document.getElementById("hello").textContent = `Hi, ${player.firstName}! Pick a game`;
  Games.api("/api/trivia/prepare", { userId: player.id }).catch(() => {});
}
