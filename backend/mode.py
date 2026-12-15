import os


dev_mode = os.environ.get("ENVIRONMENT") == "development"
test_mode = os.environ.get("ENVIRONMENT") == "test"
