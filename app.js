const canvas = document.getElementById("board");
const ctx = canvas.getContext("2d");
const scoreEl = document.getElementById("score");
const statusEl = document.getElementById("status");
const restartBtn = document.getElementById("restart");

const gridSize = 20;
const cells = canvas.width / gridSize;

let snake;
let direction;
let nextDirection;
let food;
let score;
let gameOver;
let started;
let loopId;

function init() {
  snake = [
    { x: 8, y: 10 },
    { x: 7, y: 10 },
    { x: 6, y: 10 },
  ];
  direction = { x: 1, y: 0 };
  nextDirection = { ...direction };
  food = spawnFood();
  score = 0;
  gameOver = false;
  started = false;
  scoreEl.textContent = String(score);
  statusEl.textContent = "Press an arrow key or swipe to start.";
  draw();

  clearInterval(loopId);
  loopId = setInterval(tick, 110);
}

function spawnFood() {
  while (true) {
    const candidate = {
      x: Math.floor(Math.random() * cells),
      y: Math.floor(Math.random() * cells),
    };

    const blocked = snake?.some((part) => part.x === candidate.x && part.y === candidate.y);
    if (!blocked) return candidate;
  }
}

function tick() {
  if (!started || gameOver) {
    draw();
    return;
  }

  direction = nextDirection;
  const head = snake[0];
  const newHead = { x: head.x + direction.x, y: head.y + direction.y };

  const hitWall =
    newHead.x < 0 || newHead.x >= cells || newHead.y < 0 || newHead.y >= cells;
  const hitSelf = snake.some((part) => part.x === newHead.x && part.y === newHead.y);

  if (hitWall || hitSelf) {
    gameOver = true;
    statusEl.textContent = "Game over. Press restart to play again.";
    draw();
    return;
  }

  snake.unshift(newHead);

  if (newHead.x === food.x && newHead.y === food.y) {
    score += 1;
    scoreEl.textContent = String(score);
    food = spawnFood();
    statusEl.textContent = "Nice! Keep going.";
  } else {
    snake.pop();
  }

  draw();
}

function drawCell(x, y, fill) {
  ctx.fillStyle = fill;
  ctx.fillRect(x * gridSize + 1, y * gridSize + 1, gridSize - 2, gridSize - 2);
}

function drawGrid() {
  ctx.strokeStyle = "rgba(255,255,255,0.07)";
  ctx.lineWidth = 1;

  for (let i = 1; i < cells; i += 1) {
    const pos = i * gridSize;
    ctx.beginPath();
    ctx.moveTo(pos, 0);
    ctx.lineTo(pos, canvas.height);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(canvas.width, pos);
    ctx.stroke();
  }
}

function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawGrid();

  drawCell(food.x, food.y, "#ff6b35");

  snake.forEach((part, idx) => {
    drawCell(part.x, part.y, idx === 0 ? "#b8f36a" : "#7fd13b");
  });
}

function setDirection(newDir) {
  if (gameOver) return;

  const reversed = newDir.x === -direction.x && newDir.y === -direction.y;
  if (reversed) return;

  nextDirection = newDir;
  if (!started) {
    started = true;
    statusEl.textContent = "";
  }
}

function handleKey(event) {
  const keyMap = {
    ArrowUp: { x: 0, y: -1 },
    ArrowDown: { x: 0, y: 1 },
    ArrowLeft: { x: -1, y: 0 },
    ArrowRight: { x: 1, y: 0 },
  };

  const mapped = keyMap[event.key];
  if (!mapped) return;

  event.preventDefault();
  setDirection(mapped);
}

let touchStart = null;

function handleTouchStart(event) {
  const t = event.changedTouches[0];
  touchStart = { x: t.clientX, y: t.clientY };
}

function handleTouchEnd(event) {
  if (!touchStart) return;

  const t = event.changedTouches[0];
  const dx = t.clientX - touchStart.x;
  const dy = t.clientY - touchStart.y;

  if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;

  if (Math.abs(dx) > Math.abs(dy)) {
    setDirection(dx > 0 ? { x: 1, y: 0 } : { x: -1, y: 0 });
  } else {
    setDirection(dy > 0 ? { x: 0, y: 1 } : { x: 0, y: -1 });
  }
}

document.addEventListener("keydown", handleKey);
canvas.addEventListener("touchstart", handleTouchStart, { passive: true });
canvas.addEventListener("touchend", handleTouchEnd, { passive: true });
restartBtn.addEventListener("click", init);

init();
