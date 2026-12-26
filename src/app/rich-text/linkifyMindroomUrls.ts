import { find, registerCustomProtocol } from 'linkifyjs';

// Register before any message linkification; each caller still controls what it accepts.
registerCustomProtocol('mindroom', true);

export const findLinks = find;
