import { householdPath, type FootSearch } from './householdPath';

self.onmessage = ({ data }: MessageEvent<FootSearch[]>) => {
  self.postMessage(data.map(householdPath));
};
