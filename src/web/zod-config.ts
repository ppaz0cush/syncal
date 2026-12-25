import { config } from 'zod';

// Zod otherwise tries out eval, which the Content Security Policy blocks and some browsers report as an error.
// This has to be imported before any module that defines a schema.
config({ jitless: true });
