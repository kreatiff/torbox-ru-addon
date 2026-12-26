export type NumberingMode = 'sequential' | 'parsed' | 'continuous' | 'manual';

// Plain-language names for the four numbering modes. The values are the API's
// enum and must not change; only the words a human reads do. The hint says
// what the mode does to the files so nobody has to guess from the enum name.
export const NUMBERING_OPTIONS: { value: NumberingMode; label: string; hint: string }[] = [
  {
    value: 'sequential',
    label: 'In file order',
    hint: 'Files are sorted, then numbered from the start episode: 1, 2, 3 and so on.',
  },
  {
    value: 'parsed',
    label: 'From file names',
    hint: 'Each episode number is read from its file name, such as S01E05 or "5 серия".',
  },
  {
    value: 'continuous',
    label: 'Keeps counting',
    hint: 'Files carry on from earlier seasons (episode 13, 14, ...). "Start at" is the first file’s overall number; the offset is subtracted to get this season’s numbers.',
  },
  {
    value: 'manual',
    label: 'I set each file',
    hint: 'Only files you give an episode in the list below are mapped. Everything else is skipped.',
  },
];
