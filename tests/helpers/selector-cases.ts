// Synthetic requests with the tools each one needs, for judging a tool selector. No real data. Written by hand, so
// they say what a reasonable assistant would need, not what the owner actually asks: shadow mode answers that.
export interface SelectorCase {
  id: string;
  message: string;
  recent?: Array<{ role: 'user' | 'assistant'; text: string }>;
  recentTools?: string[];
  /** Every entry is needed; "a|b" means either one will do. Empty = no tool is needed. */
  needs: string[];
  /** Needed only once a first result has been read: no selector can be expected to see these coming. */
  later?: string[];
  /** Held out: not for tuning thresholds, only for confirming them. */
  held?: boolean;
  /** What a model without a catalog might ask find_tools for (offline retrieval check). */
  query?: string;
}

const c = (
  id: string,
  message: string,
  needs: string[],
  query?: string,
  extra: Partial<SelectorCase> = {},
): SelectorCase => ({ id, message, needs, ...(query ? { query } : {}), ...extra });

const CASES: SelectorCase[] = [
  c('n1', 'hey alfred', []),
  c('n2', 'what is kubernetes?', []),
  c('n3', 'explain the difference between a stack and a queue', []),
  c('n4', 'thanks man', []),
  c('n5', 'what do you think about splitting this into two services?', []),
  c('n6', 'write me a haiku about deadlines', []),
  c('n7', 'what is 17 * 23', []),
  c('n8', 'how do i say good luck in french', []),
  c(
    'l1',
    'send me the latest big data lecture',
    ['lms_search_materials', 'lms_send_document'],
    'find and send a course lecture file',
  ),
  c(
    'l2',
    'what assignments are due this week?',
    ['lms_deadlines'],
    'university assignment deadlines',
  ),
  c('l3', 'what did i get on the networks quiz', ['lms_grades'], 'course grades and marks'),
  c('l4', 'any new announcements from my courses?', ['lms_announcements'], 'course announcements'),
  c(
    'l5',
    'summarise week 4 slides for operating systems',
    ['lms_search_materials', 'lms_read_document'],
    'read the text of a course document',
  ),
  c(
    'l6',
    'what does the ML assignment actually ask for?',
    ['lms_assignment_details|lms_deadlines'],
    'details of one assignment',
  ),
  c('g1', 'any unread emails?', ['gmail_list_unread|gmail_search_messages'], 'list unread email'),
  c(
    'g2',
    'find the assignment my professor emailed me and send me its pdf',
    ['gmail_search_messages', 'gmail_list_attachments', 'gmail_get_attachments', 'artifact_send'],
    'search email attachments and send a file to the chat',
  ),
  c(
    'g3',
    'email sara that i will be 10 minutes late',
    ['gmail_create_draft', 'gmail_send_draft'],
    'write and send an email',
  ),
  c(
    'g4',
    'reply to the last mail from the registrar saying thanks',
    ['gmail_search_messages', 'gmail_create_reply_draft', 'gmail_send_draft'],
    'reply to an email',
  ),
  c(
    'g5',
    'what did the internship people say in that thread',
    ['gmail_search_messages', 'gmail_read_thread|gmail_read_message'],
    'search and read an email thread',
  ),
  c(
    'g6',
    'send that report to my manager tomorrow at 9',
    ['gmail_schedule_draft', 'gmail_create_draft'],
    'schedule an email to be sent later',
  ),
  c(
    'h1',
    'give me the latest 2 commits from my alfred repo',
    ['cli_execute'],
    'list github commits of a repository',
  ),
  c(
    'h2',
    'why did the last ci run fail on alfred?',
    ['cli_execute'],
    'inspect failed github workflow runs',
  ),
  c('h3', 'any open pull requests on the aquapulse repo', ['cli_execute'], 'github pull requests'),
  c(
    'h4',
    'ask claude to fix the flaky test in my repo',
    ['coding_start'],
    'delegate a coding task to claude code',
  ),
  c(
    'h5',
    'check my latest github commit and have claude investigate it',
    ['cli_execute', 'coding_start'],
    'github commits and start a claude coding session',
  ),
  c('h6', 'is claude done yet?', ['coding_status'], 'status of the coding session'),
  c(
    'h7',
    'open a pull request for what claude changed',
    ['coding_create_pr', 'coding_status|coding_diff'],
    'create a pull request from the coding session',
  ),
  c('r1', 'remind me to submit the form on friday', ['responsibility_add'], 'set a reminder'),
  c('r2', 'what do i still owe people?', ['responsibility_list'], 'list open reminders and tasks'),
  c(
    'r3',
    'send me a briefing every morning at 8',
    ['briefing_schedule'],
    'schedule a recurring daily briefing',
  ),
  c(
    'm1',
    'remember that my student id is on the blue card',
    ['memory_propose'],
    'save a fact to memory',
  ),
  c('m2', 'what did i tell you about my flatmate?', ['memory_search'], 'search remembered facts'),
  c('d1', 'how many days until december 15', ['util_date_math|system_get_time'], 'date arithmetic'),
  c(
    'a1',
    'what is in the pdf i just sent you',
    ['attachment_read', 'attachment_list'],
    'read a file attached in chat',
  ),
  c('x1', 'what have you done for me today?', ['action_history'], 'history of actions taken'),
  c('f1', 'send it', ['gmail_send_draft'], 'send the email draft', {
    recent: [
      { role: 'user', text: 'draft a mail to ali about the meeting' },
      { role: 'assistant', text: 'drafted it. want me to send it?' },
    ],
    recentTools: ['gmail_create_draft'],
  }),
  c(
    'f2',
    'do the same for the other course',
    ['lms_search_materials', 'lms_send_document'],
    'send a course lecture file',
    {
      recent: [
        { role: 'user', text: 'send me the latest big data lecture' },
        { role: 'assistant', text: 'sent it. you also have cloud computing.' },
      ],
      recentTools: ['lms_search_materials', 'lms_send_document'],
    },
  ),
  c('f3', 'what about tomorrow?', ['lms_deadlines'], 'deadlines on a date', {
    recent: [
      { role: 'user', text: 'anything due today?' },
      { role: 'assistant', text: 'nothing due today.' },
    ],
    recentTools: ['lms_deadlines'],
  }),
  c('f4', 'undo that', ['responsibility_update|action_history'], 'cancel or undo a reminder', {
    recent: [
      { role: 'user', text: 'remind me to call mum at 6' },
      { role: 'assistant', text: 'done, 6pm.' },
    ],
    recentTools: ['responsibility_add'],
  }),
  c('f5', 'yes', ['cli_execute'], 'github commits', {
    recent: [
      { role: 'user', text: 'did my teammate push anything?' },
      { role: 'assistant', text: 'want me to check the commits on the repo?' },
    ],
  }),
  c('f6', 'tell claude to continue', ['coding_message'], 'send a message to the coding session', {
    recent: [
      { role: 'assistant', text: 'claude paused and asked whether to update the tests too.' },
    ],
    recentTools: ['coding_start'],
  }),
  c('f7', 'lol nice', [], undefined, {
    recent: [{ role: 'assistant', text: 'sent the lecture.' }],
    recentTools: ['lms_send_document'],
  }),
  c('n9', 'what is github actions?', []),
  c('n10', 'how does gmail decide what is spam?', []),
  c('n11', 'explain that again but simpler', [], undefined, {
    recent: [
      { role: 'user', text: 'what is a mutex?' },
      { role: 'assistant', text: 'a lock only one thread can hold.' },
    ],
  }),
  c('d2', 'what time is it', ['system_get_time'], 'current time'),
  c(
    'l7',
    'how am i doing in databases overall',
    ['lms_course_overview|lms_grades'],
    'overview of one course',
  ),
  c(
    'l8',
    'get me the pdf instead',
    ['lms_search_materials', 'lms_send_document'],
    'send a course file',
    {
      recent: [
        { role: 'user', text: 'send the week 3 slides for databases' },
        { role: 'assistant', text: 'sent the powerpoint.' },
      ],
      recentTools: ['lms_search_materials', 'lms_send_document'],
    },
  ),
  c('l9', 'which courses am i enrolled in', ['lms_courses'], 'list enrolled courses'),
  c('g7', 'brief me on my unread mail', ['gmail_list_unread'], 'summary of unread email'),
  c('g8', 'change the subject to final submission', ['gmail_create_draft'], 'edit an email draft', {
    recent: [
      { role: 'user', text: 'draft a mail to dr khan about the project' },
      { role: 'assistant', text: 'drafted, subject is project update.' },
    ],
    recentTools: ['gmail_create_draft'],
  }),
  c(
    'g9',
    'did my scheduled mail to ali go out?',
    ['gmail_list_scheduled|gmail_verify_scheduled'],
    'check scheduled emails',
  ),
  c('g10', 'actually cancel that', ['gmail_cancel_scheduled'], 'cancel a scheduled email', {
    recent: [{ role: 'assistant', text: 'scheduled it for 9am tomorrow.' }],
    recentTools: ['gmail_schedule_draft'],
  }),
  c(
    'a2',
    'send me that report file you made yesterday',
    ['attachment_list|action_history', 'artifact_send'],
    'find a stored file and send it',
  ),
  c(
    'a3',
    'put my deadlines into a file and send it to me',
    ['lms_deadlines', 'artifact_create', 'artifact_send'],
    'create a document file and send it',
  ),
  c('a4', 'summarise the file i just attached', ['attachment_read'], 'read an attached file'),
  c('h8', 'which of my repos has aqua in the name', ['cli_execute'], 'list github repositories'),
  c(
    'h9',
    'which gh command shows workflow logs?',
    ['cli_search|cli_help'],
    'command line documentation search',
  ),
  c('h10', 'show me what claude changed', ['coding_diff'], 'diff of the coding session'),
  c('h11', 'stop the coding task', ['coding_cancel'], 'cancel the coding session'),
  c(
    'h12',
    'tell it to add tests too',
    ['coding_message'],
    'send a follow-up instruction to claude code',
    {
      recent: [
        { role: 'user', text: 'have claude fix the login bug' },
        { role: 'assistant', text: 'claude is on it.' },
      ],
      recentTools: ['coding_start'],
    },
  ),
  c(
    'x2',
    'summarise the latest mail from the devops team',
    ['gmail_search_messages|gmail_list_unread', 'gmail_read_message|gmail_read_thread'],
    'search and read email',
    {
      later: ['cli_execute'],
    },
  ),
  c(
    'x3',
    'check my deadlines and remind me a day before the earliest',
    ['lms_deadlines', 'responsibility_add'],
    'deadlines and reminders',
  ),
  c(
    'x4',
    'look at the announcement about the quiz and add it to my reminders',
    ['lms_announcements', 'responsibility_add'],
    'course announcements and reminders',
    {
      later: ['lms_assignment_details'],
    },
  ),
];

const HELD_OUT = new Set(
  'n3 n6 n10 d2 l2 l5 l8 g2 g5 g8 g10 h2 h5 h10 h12 r2 m2 a2 x2 f2 f4 f6'.split(' '),
);

export const SELECTOR_CASES: SelectorCase[] = CASES.map((k) => ({
  ...k,
  held: HELD_OUT.has(k.id),
}));
