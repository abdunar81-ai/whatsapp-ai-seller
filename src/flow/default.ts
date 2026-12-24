import type { Flow } from "../store/flow.js";

// The first map: the live text script of 2026-12-14 split into cards, wording unchanged. The three
// polite endings (other subjects, other grades, current students) are new: the script only said to stop.

const TEST = "https://glucoseonline.github.io/glucose-tests1";
const linkText = (name: string, file: string) => `Танысқаныма қуаныштымын, {name}! 💚

Сізге таңдау пәндеріңізге сәйкес пробный тестімізді жіберемін:

${name}: ${TEST}/${file}?ref={ref}

Тапсыруға 10 сағат уақытыңыз бар, одан кейін сілтеме жойылады.`;

const RESULT_AUTO = "Соңғы хабарлама 📊 белгісінен басталады: тест нәтижесі жүйеден автоматты түрде келді.";
const RESULT_SELF = "Оқушы тест нәтижесін өзі жіберді: балын жазды немесе нәтиженің суретін (📷) жіберді.";

export const DEFAULT_FLOW: Flow = {
  info: `- GLUCOSE білім беру орталығы — ҰБТ-ға дайындық. Биология, Химия, География, Тарих бойынша дайындаймыз.
- Оқушыға «GLUCOSE білім беру орталығы» атынан жазасың.
- Бағаны, пакеттерді және төлем шарттарын өзің айтпа: оларды «арнайы маманымыз» түсіндіреді, атын айтпа.
- Мақсат: 10–11 сынып оқушысы БИО-ХИМ немесе БИО-ГЕО пробный тестін тапсырып, нәтижесімен арнайы маманға өтуі керек.`,
  language: "kk",
  maxChars: 150,
  nodes: [
    {
      id: "start",
      type: "question",
      title: "Сәлемдесу",
      x: 520,
      y: 0,
      kk: `Сәлеметсіз бе! 💚
Байланыста GLUCOSE білім беру орталығы!

Сізге тестті жіберу үшін төмендегі сұрақтарға жауап бере өтсеңіз:

Есіміңіз:
Сыныбыңыз:
Таңдау пәндеріңіз:`,
      ru: "",
      hint: "Сыныбы мен таңдау пәндері белгілі болмайынша осы қадамда қал және жетпейтінін сұра. Есімін айтпаса да әрі қарай өтуге болады.",
      stage: "qualifying",
      files: [],
    },
    { id: "chem", type: "message", title: "Тест: БИО-ХИМ", x: 160, y: 290, kk: linkText("БИО-ХИМ", "glucose_bio_chem_a_test%20(6).html"), ru: "", hint: "", stage: "test_sent", files: [] },
    { id: "geo", type: "message", title: "Тест: БИО-ГЕО", x: 440, y: 290, kk: linkText("БИО-ГЕО", "glucose_bio_geo_a_test%20(1).html"), ru: "", hint: "", stage: "test_sent", files: [] },
    {
      id: "other",
      type: "end",
      title: "Басқа пәндер",
      x: 740,
      y: 290,
      kk: "Рақмет, {name}! Біз Биология, Химия, География және Тарих бойынша дайындаймыз, сондықтан бұл пәндерге тестіміз әзірге жоқ. ҰБТ-ға сәттілік тілейміз! 💚",
      ru: "",
      hint: "",
      stage: "",
      files: [],
    },
    {
      id: "grade",
      type: "end",
      title: "Басқа сынып",
      x: 1000,
      y: 290,
      kk: "Рақмет, {name}! Қазір біз 10–11 сынып оқушыларын дайындаймыз. 10-сыныпқа келгенде жазыңыз, қуана көмектесеміз! 💚",
      ru: "",
      hint: "",
      stage: "",
      files: [],
    },
    {
      id: "own",
      type: "end",
      title: "GLUCOSE оқушысы",
      x: 1260,
      y: 290,
      kk: "Бізбен бірге дайындалып жатқаныңызға қуаныштымыз, {name}! ҰБТ-ға сәттілік тілейміз! 💚",
      ru: "",
      hint: "",
      stage: "",
      files: [],
    },
    {
      id: "remind",
      type: "reminder",
      title: "Еске салу",
      x: -140,
      y: 540,
      kk: `{name}, қазір қай деңгейде жүргеніңізді білгіңіз келмей ме? 😊
Тестті тапсырып, *нәтижеңізді осында жіберіңіз*. Бірге талдап, тегін консультация беремін 💚
Сілтеменің жойылуына аз уақыт қалды ⏳`,
      ru: "",
      hint: "Тест сілтемесін оқушы сұраса ғана қайта жібер.",
      stage: "",
      files: [],
    },
    {
      id: "res_auto",
      type: "message",
      title: "Нәтиже өзі келді",
      x: 220,
      y: 780,
      kk: `{name}, тестті аяқтағаныңызды көрдім, нәтижеңіз маған келді! 💚
Сіз {score} жинадыңыз.`,
      ru: "",
      hint: "",
      stage: "",
      files: [],
    },
    { id: "res_self", type: "message", title: "Нәтижені оқушы жіберді", x: 500, y: 780, kk: "Нәтижеңізді жібергеніңізге рақмет!", ru: "", hint: "", stage: "", files: [] },
    {
      id: "expert",
      type: "end",
      title: "Арнайы маманға өту",
      x: 360,
      y: 980,
      kk: `Енді қазіргі дайындық деңгейіңізді білдіңіз. Қай тақырыптарды қайталау қажет екенін де анықтап алуға болады.

Осы нәтижеңіз бойынша біздің арнайы мамандарымыз ҰБТ-ға дайындық бойынша жеке жоспар құрып береді. Кезегіңізді күтпеу үшін мына сілтеме бойынша өтсеңіз болады: https://clck.ru/3Xe44t`,
      ru: "",
      hint: "",
      stage: "presented",
      files: [],
    },
  ],
  edges: [
    { id: "e1", from: "start", to: "chem", kind: "answer", label: "10–11, БИО-ХИМ", when: "Оқушы 10 немесе 11 сыныпта оқиды және биология мен химияны таңдады (екеуі де белгілі)." },
    { id: "e2", from: "start", to: "geo", kind: "answer", label: "10–11, БИО-ГЕО", when: "Оқушы 10 немесе 11 сыныпта оқиды және биология мен географияны таңдады (екеуі де белгілі)." },
    { id: "e3", from: "start", to: "other", kind: "answer", label: "Басқа пәндер", when: "Оқушының екі таңдау пәні БИО-ХИМ де, БИО-ГЕО да емес (мысалы, математика мен физика). Тек бір пәнін айтса, екіншісін сұра." },
    { id: "e4", from: "start", to: "grade", kind: "answer", label: "Басқа сынып", when: "Оқушы 10 немесе 11 сыныпта емес (мысалы, 9-сынып)." },
    { id: "e5", from: "start", to: "own", kind: "answer", label: "Бізде оқиды", when: "Оқушы қазір GLUCOSE курсында оқитынын айтты." },
    { id: "e6", from: "chem", to: "remind", kind: "silence", label: "Үнсіз", when: "" },
    { id: "e7", from: "geo", to: "remind", kind: "silence", label: "Үнсіз", when: "" },
    { id: "e8", from: "chem", to: "res_auto", kind: "answer", label: "📊 Нәтиже", when: RESULT_AUTO },
    { id: "e9", from: "geo", to: "res_auto", kind: "answer", label: "📊 Нәтиже", when: RESULT_AUTO },
    { id: "e10", from: "remind", to: "res_auto", kind: "answer", label: "📊 Нәтиже", when: RESULT_AUTO },
    { id: "e11", from: "chem", to: "res_self", kind: "answer", label: "Өзі жіберді", when: RESULT_SELF },
    { id: "e12", from: "geo", to: "res_self", kind: "answer", label: "Өзі жіберді", when: RESULT_SELF },
    { id: "e13", from: "remind", to: "res_self", kind: "answer", label: "Өзі жіберді", when: RESULT_SELF },
    { id: "e14", from: "res_auto", to: "expert", kind: "auto", label: "бірден", when: "" },
    { id: "e15", from: "res_self", to: "expert", kind: "auto", label: "бірден", when: "" },
  ],
};
