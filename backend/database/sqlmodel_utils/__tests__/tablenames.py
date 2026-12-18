"""What `tablename(...)` names a model's table, and what it refuses."""

from database.sqlmodel_utils.associations import ForeignKeyField, compute_tablename
from database.sqlmodel_utils.tablenames import parts_from_setting

from pytest import raises


def test_a_plural_table_is_the_class_name_snake_cased_with_an_s():
    assert compute_tablename("CourseEnrollment", parts_from_setting("plural")) == "course_enrollments"


def test_a_class_ending_in_y_names_a_plural_table_ending_in_ies():
    assert compute_tablename("Company", parts_from_setting("plural")) == "companies"
    # only for the plural: a singular name keeps its y
    assert compute_tablename("Company", parts_from_setting("singular")) == "company"


def test_a_name_longer_than_postgres_allows_is_refused():
    with raises(ValueError, match="63"):
        compute_tablename("x" * 63, parts_from_setting("plural"))


def test_set_null_needs_a_nullable_key():
    with raises(ValueError, match="SET NULL"):
        ForeignKeyField("courses", ondelete="SET NULL")
