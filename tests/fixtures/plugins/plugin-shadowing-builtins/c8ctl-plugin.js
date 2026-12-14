/**
 * Test plugin for built-in precedence: `deploy` is a built-in verb, `w` a
 * verb alias and `env` a help topic. All three must be dropped at load time
 * (with a warning) and kept out of help and completion; `shadow-ok` is a
 * control that must stay registered.
 */
const say = (name) => async (args) => {
  console.log(JSON.stringify({ from: 'plugin-shadowing-builtins', name, args }));
};

export const commands = {
  deploy: say('deploy'),
  w: say('w'),
  env: say('env'),
  'shadow-ok': say('shadow-ok'),
};

export const metadata = {
  name: 'plugin-shadowing-builtins',
  description: 'Plugin that tries to shadow built-ins',
  commands: {
    deploy: { description: 'SHADOW deploy' },
    w: { description: 'SHADOW w' },
    env: { description: 'SHADOW env' },
    'shadow-ok': { description: 'SHADOW ok' },
  },
};
