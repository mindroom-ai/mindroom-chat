export type PollKind = 'disclosed' | 'undisclosed';
export type PollAnswerOption = { id: string; text: string };
export type PollDraft = {
  question: string;
  kind: PollKind;
  maxSelections: number;
  answers: PollAnswerOption[];
};
export type ParsedPollStart = PollDraft;
export type PollDraftValidation =
  'question' | 'answerCount' | 'answerText' | 'duplicateAnswers' | 'maxSelections' | 'size';

export type PollResults = {
  isEnded: boolean;
  hasResponses: boolean;
  showResults: boolean;
  totalVoters: number;
  myAnswers: string[];
  undecryptableCount: number;
  answers: { id: string; count: number; percent: number; voters: string[] }[];
  winnerIds: string[];
};
