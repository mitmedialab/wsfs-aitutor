import os
import time
import logging
from logging.handlers import RotatingFileHandler
from contextlib import contextmanager
from typing import Optional

logging.basicConfig(level=logging.INFO,
                    format='%(asctime)s - %(levelname)s - %(message)s')

log_dir = "logs"
os.makedirs(log_dir, exist_ok=True)


def get_operation_logger(name="operation", *, use_file_handler=True, use_console_handler=True):
    logger = logging.getLogger(name)
    logger.setLevel(logging.INFO)

    formatter = logging.Formatter(
        '%(asctime)s - %(name)s - %(levelname)s - %(message)s'
    )

    if use_file_handler:
        # Create a RotatingFileHandler
        file_handler = RotatingFileHandler(
            filename=os.path.join(log_dir, f"{name}.log"),
            maxBytes=10 * 1024 * 1024,  # 10 MB per log file
            backupCount=5,              # Keep up to 5 backup files
            encoding='utf-8'
        )
        file_handler.setLevel(logging.INFO)
        file_handler.setFormatter(formatter)

        logger.addHandler(file_handler)

    return logger


default_operation_logger = get_operation_logger()


@contextmanager
def log_operation_time(step_name: str, logger=default_operation_logger, start_time: Optional[float] = None):
    if start_time is None:
        start_time = time.time()
    try:
        yield
    finally:
        end_time = time.time()
        elapsed_time = end_time - start_time
        logger.info(
            f"{step_name} completed in {elapsed_time:.3f} seconds")
