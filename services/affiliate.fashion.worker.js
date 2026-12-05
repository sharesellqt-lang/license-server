"use strict";

const fashionService = require(
    "./affiliate.fashion.service"
);

let timer = null;
let running = false;

const POLL_INTERVAL_MS = 5000;
const WORKER_NAME = `fashion-${process.pid}`;

async function tick() {
    if (running) return;

    running = true;

    try {
        const result = await fashionService.processNextJob(
            WORKER_NAME
        );

        if (result.status !== "idle") {
            console.log(
                "[AFFILIATE FASHION WORKER]",
                result
            );
        }
    } catch (error) {
        console.error(
            "[AFFILIATE FASHION WORKER]",
            error
        );
    } finally {
        running = false;
    }
}

function start() {
    if (timer) return;

    console.log(
        "[AFFILIATE FASHION WORKER] Started:",
        WORKER_NAME
    );

    tick();

    timer = setInterval(
        tick,
        POLL_INTERVAL_MS
    );
}

function stop() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

module.exports = {
    start,
    stop,
    tick
};