// Test preload: makes Date.now() advance at a tenth of real speed, so the
// watcher's 1000 ms deploy cooldown spans ~10 s of real time. A save made
// right after the first deployment is then inside the cooldown however
// slowly the runner schedules it. Timers (setTimeout) keep real time.
const realNow = Date.now.bind(Date);
const origin = realNow();
Date.now = () => origin + Math.floor((realNow() - origin) / 10);
