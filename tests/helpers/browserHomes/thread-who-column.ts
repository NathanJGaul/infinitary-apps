import { CardStore } from "../../../src/core/storage/cardStore";
import { openDatabase } from "../../../src/core/storage/db";
import { seedTask } from "../../../src/core/tasks/seedTask";
import { TaskService } from "../../../src/core/tasks/taskService";
import type { HomeRead } from "../browserFreshHome";

const CARD_ID = "thread-who-column";

export const asked: HomeRead[] = [["inf:cards:thread", [CARD_ID]]];

type Words = { title: string; captain: string; crewmate: string[]; firstmate: string };

export default function seed(userDataDir: string, words: Words): void {
  const db = openDatabase(userDataDir);
  try {
    const task = seedTask(new TaskService({ db, strict: true }), {
      id: "thread-who-column",
      title: "Revisar la página de ajustes",
      status: "queued",
      startPolicy: "on-request",
    });
    const cards = new CardStore(db);
    cards.upsert({
      id: CARD_ID,
      taskId: task.id,
      author: "crewmate",
      meta: "crewmate",
      priority: 30,
      title: words.title,
      body: "<p>La página de ajustes carga en menos de un segundo.</p>",
      status: "ready",
      createdAt: Date.now(),
      actions: [
        { id: "later", label: "Ahora no", variant: "secondary" },
        { id: "go", label: "Seguir", variant: "primary", default: true },
      ],
    });
    cards.appendMessage({ cardId: CARD_ID, who: "captain", text: words.captain });
    cards.appendMessage({ cardId: CARD_ID, who: "firstmate", text: words.firstmate });
    for (const text of words.crewmate)
      cards.appendMessage({ cardId: CARD_ID, who: "crewmate", text });
  } finally {
    db.close();
  }
}
